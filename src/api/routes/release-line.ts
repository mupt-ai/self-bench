import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { ArtifactStore } from "../../artifacts/index.js";
import { canRelease, RELEASE_REFUSED } from "../../contracts/config/release.js";
import type { Database } from "../../db/client.js";
import {
  type AnyLine,
  currentOf,
  headOf,
  type LinePayload,
  ReleaseConflict,
  type ReleaseRow,
  type ReleaseStore,
} from "../../db/releases.js";
import type { Org, User, UserStore } from "../../db/users.js";
import type { ModelSummaryReport } from "../../evaluation/summaries/model-summary.js";
import {
  type BuiltRelease,
  buildRelease,
  type ReleaseChoice,
  ReleaseRefused,
} from "../../public/release-build.js";
import { freezeGrading } from "../../public/release-grading.js";
import { previewRelease, type ReleaseInputs } from "../../public/release-preview.js";
import { releasedTrials } from "../../public/release-sources.js";
import { summaryOf, viewOf } from "../../public/release-views.js";
import { GitHubOAuthError } from "../../third_party/github/oauth.js";
import { tenantFor } from "../auth/tenant.js";
import { readBody, sendJson, trustedMutation } from "../http.js";
import type { Reply } from "./org-scope.js";
import { chosen, type ReleaseRequest, releaseRequest } from "./release-request.js";

/** What a line's rule reads now: its inputs, and the Model Summaries report it may publish. */
interface Gathered {
  inputs: ReleaseInputs;
  report?: ModelSummaryReport;
}

/** A release ready to write: what its row stores, beyond the line, head and releaser. */
interface Built {
  fullName: string;
  hash: string;
  payload: LinePayload;
  detail: Record<string, unknown>;
}

/**
 * One kind of release line: a connected repository's, or a repository group's. The routes are
 * the same for both; a kind says only where its line is, what its rule reads, how a release of
 * it is checked and built, and what changes on selfbench.dev when it does.
 */
export interface LineKind<Subject> {
  /** `[org, key, section?, action?]` of the routes' paths. */
  readonly route: RegExp;
  readonly notFound: string;
  find(tenant: Org, key: string): Promise<Subject | undefined>;
  lineOf(tenant: Org, subject: Subject): AnyLine;
  gather(
    tenant: Org,
    subject: Subject,
    rows: readonly ReleaseRow<LinePayload>[],
  ): Promise<Gathered>;
  /** Checks the release live (GitHub, the request's options) and builds it, or refuses. */
  build(context: {
    tenant: Org;
    subject: Subject;
    user: User;
    token: string;
    body: ReleaseRequest;
    gathered: Gathered;
  }): Promise<Built | Reply>;
  /** A group's members (GitHub ids), whose runs hold its trials too. */
  membersOf?(payload: LinePayload): readonly number[];
  /** Told after a publish or unpublish of the line, with the row it wrote or hid. */
  changed(tenant: Org, row: ReleaseRow<LinePayload>, user: User, released: boolean): void;
}

export interface LineRoutesOptions {
  readonly users: UserStore;
  readonly db: Database;
  readonly artifacts: ArtifactStore;
  readonly releases: Pick<ReleaseStore, "list" | "insert" | "withdrawLine">;
  readonly publicUrl: string;
  /** Origin of the results site, for links to released pages; null when there is none. */
  readonly resultsSiteUrl: string | null;
}

/** Whether a step answered with a reply that ends the release, rather than its result. */
export const isReply = <T extends object>(value: T | Reply): value is Reply => Array.isArray(value);

/**
 * Builds the release a request asks for (release-build.ts). Every kind of line builds it the
 * same way, then adds its own card metadata; a request it cannot meet is refused.
 */
export function buildRequested(
  gathered: Gathered,
  body: ReleaseRequest,
  context: Pick<Parameters<typeof buildRelease>[2], "repository" | "publisher">,
): BuiltRelease | Reply {
  const { head: _head, fingerprint: _fingerprint, ...choice } = body;
  const { report } = gathered;
  try {
    return buildRelease(gathered.inputs, choice as ReleaseChoice, {
      ...context,
      ...(report ? { summaries: report } : {}),
    });
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    return [400, { error: error.message }];
  }
}

/** The publisher as a release names it: the workspace, with its avatar when it has one. */
export const publisherOf = (tenant: Org) => ({
  login: tenant.login,
  kind: tenant.kind,
  ...(tenant.avatarUrl ? { avatarUrl: tenant.avatarUrl } : {}),
});

/**
 * A line's publish page: what is public beside what the results give now, publishing, and
 * unpublishing. A publish names the head and preview fingerprint it was confirmed on, so a
 * teammate's publish, or results that changed since, answer 409 with the fresh preview; the
 * same page published again writes no row.
 */
export function createLineRoutes<Subject>(options: LineRoutesOptions, kind: LineKind<Subject>) {
  const { users, releases } = options;
  const list = (line: AnyLine) => releases.list<LinePayload>(line);
  const view = async (tenant: Org, subject: Subject, rows: readonly ReleaseRow<LinePayload>[]) => {
    const gathered = await kind.gather(tenant, subject, rows);
    const preview = previewRelease(gathered.inputs);
    return { gathered, view: viewOf(rows, preview, options.resultsSiteUrl, gathered.report) };
  };
  const trials = releasedTrials(options.db, options.artifacts);

  const release = async (
    tenant: Org,
    subject: Subject,
    user: User,
    rows: readonly ReleaseRow<LinePayload>[],
    body: ReleaseRequest,
  ): Promise<Reply> => {
    const line = kind.lineOf(tenant, subject);
    const { gathered, view: fresh } = await view(tenant, subject, rows);
    const head = headOf(rows);
    // Someone released, or withdrew and released, since this person looked.
    if (body.head !== (head?.id ?? null))
      return [
        409,
        {
          error: head
            ? `${head.releasedByLogin} published at ${head.releasedAt}. Review the refreshed preview.`
            : "What you saw is gone. Review the refreshed preview.",
          ...fresh,
        },
      ];
    // Results, tasks, or the current release changed since the preview was taken.
    if (body.fingerprint !== fresh.preview.fingerprint)
      return [
        409,
        {
          error:
            "Results, tasks, or the public page changed since you opened this. Review the refreshed preview.",
          ...fresh,
        },
      ];
    if (body.selection) {
      if (body.settings || body.update) return [400, { error: "Choose one selection format." }];
      const { selection, ...rest } = body;
      const cohorts = fresh.preview.cohorts;
      const cohort = (body.tasks === "current" ? cohorts.current : undefined) ?? cohorts.published;
      if (!cohort)
        return [400, { error: "nothing to publish yet; run models on approved tasks first" }];
      try {
        body = releaseRequest.parse({ ...rest, ...chosen(selection, cohort.rows) });
      } catch (error) {
        return [
          400,
          {
            error:
              error instanceof Error && !(error instanceof z.ZodError)
                ? error.message
                : "Invalid release selection.",
          },
        ];
      }
    }
    const token = await users.gitHubToken(user.githubId);
    if (!token) throw new GitHubOAuthError("no GitHub token stored for this user", 401);
    const built = await kind.build({ tenant, subject, user, token, body, gathered });
    if (isReply(built)) return built;
    const seen = currentOf(rows);
    const unchanged = seen?.hash === built.hash;
    if (built.payload.trialsPublished && !unchanged) {
      const members = kind.membersOf?.(built.payload);
      const home = { ...line, ...(members ? { members } : {}) };
      await freezeGrading(options.artifacts, trials, home, built.detail);
    }
    // Read again after the slow steps: whoever published or unpublished meanwhile is not undone.
    const now = await list(line);
    if (headOf(now)?.id !== head?.id || currentOf(now)?.id !== seen?.id)
      return [
        409,
        {
          error: "The public page changed while this was publishing. Review the refreshed preview.",
          ...(await view(tenant, subject, now)).view,
        },
      ];
    // The same page writes no row: a double click or a retry.
    if (seen && unchanged) return [200, { unchanged: true, release: summaryOf(seen) }];
    try {
      const row = await releases.insert<LinePayload>({
        line,
        fullName: built.fullName,
        publisherLogin: tenant.login,
        ...(head ? { predecessorId: head.id } : {}),
        releasedBy: { id: user.id, login: user.login },
        hash: built.hash,
        payload: built.payload,
        detail: built.detail,
      });
      kind.changed(tenant, row, user, true);
      return [201, { release: summaryOf(row) }];
    } catch (error) {
      if (!(error instanceof ReleaseConflict)) throw error;
      return [
        409,
        {
          error: "Someone else published first. Review the refreshed preview.",
          ...(await view(tenant, subject, await list(line))).view,
        },
      ];
    }
  };

  return {
    /** Answers the kind's release routes; true when the response was sent. */
    async handle(
      request: IncomingMessage,
      url: URL,
      response: ServerResponse,
      user: User,
    ): Promise<boolean> {
      const match = kind.route.exec(url.pathname);
      if (!match?.[1] || !match[2]) return false;
      response.setHeader("cache-control", "no-store");
      const section = match[3];
      const tenant = await tenantFor(users, user, match[1]);
      // Releasing is only for the workspaces a deployment lists, whatever is released.
      if (tenant && !canRelease(tenant)) {
        sendJson(response, 403, { error: RELEASE_REFUSED });
        return true;
      }
      const subject = tenant ? await kind.find(tenant, match[2]) : undefined;
      if (!tenant || subject === undefined) {
        sendJson(response, 404, { error: kind.notFound });
        return true;
      }
      const mutation = request.method === "POST";
      if (mutation && !trustedMutation(request, options.publicUrl, user)) {
        sendJson(response, 403, { error: "Same-origin JSON request required" });
        return true;
      }
      const line = kind.lineOf(tenant, subject);
      const rows = await list(line);
      let reply: Reply;
      if (request.method === "GET" && section === "preview") {
        reply = [200, (await view(tenant, subject, rows)).view];
      } else if (mutation && section === "unpublish") {
        const current = currentOf(rows);
        if (current) {
          await releases.withdrawLine(line, user.login);
          kind.changed(tenant, current, user, false);
        }
        reply = current ? [200, { unpublished: true }] : [404, { error: "Nothing is public here" }];
      } else if (mutation && !section) {
        const body = releaseRequest.parse(
          JSON.parse((await readBody(request, 1024 * 1024)).toString()),
        );
        reply = await release(tenant, subject, user, rows, body);
      } else reply = [405, { error: "Method not allowed" }];
      sendJson(response, reply[0], reply[1]);
      return true;
    },
  };
}
