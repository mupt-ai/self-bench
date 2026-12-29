import type { KeyProvider } from "@mupt-ai/dari-gateway/keys";
import { useEffect, useState } from "react";
import type { CredentialDraft, CredentialInfo } from "../../../src/db/credentials";
import type { CatalogModel } from "../../../src/gateway/catalog";
import { requestJson } from "../../shared/api/client";
import { evaluationRequest } from "../../shared/api/evaluation";
import { isSandbox } from "../credentials/credential-presentation";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useSetupStatus } from "../setup/SetupStatus";
import { useOrg } from "../shell/SiteLayout";

export type ReviewModel = { credentialId: string; model: string };
export const emptyModel: ReviewModel = { credentialId: "", model: "" };

export function useReviewModels() {
  const { org } = useOrg();
  const { url } = useEvaluationScope();
  const setup = useSetupStatus();
  const endpoint = `/api/orgs/${encodeURIComponent(org.login)}/credentials`;
  type WorkspaceKeys = {
    credentials: CredentialInfo[];
    privateAccounts?: CredentialInfo[];
    canManage: boolean;
    keyProviders?: readonly KeyProvider[];
    bedrockExternalId?: string | null;
  };
  const [data, setData] = useState<WorkspaceKeys & { models: CatalogModel[]; endpoint: string }>();
  const [editing, setEditing] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setError("");
    setEditing("");
    void Promise.all([
      requestJson<WorkspaceKeys>(endpoint),
      requestJson<{ models: CatalogModel[] }>(`${url}/catalog`),
    ]).then(
      ([
        { credentials, privateAccounts = [], canManage, keyProviders, bedrockExternalId },
        { models },
      ]) => {
        if (live)
          setData({
            credentials,
            privateAccounts,
            canManage,
            ...(keyProviders && { keyProviders }),
            bedrockExternalId: bedrockExternalId ?? null,
            models,
            endpoint,
          });
      },
      (cause: Error) => live && setError(cause.message),
    );
    return () => {
      live = false;
    };
  }, [endpoint, url]);
  const current = data?.endpoint === endpoint ? data : undefined;
  const options = current && {
    models: current.models,
    accounts: current.privateAccounts ?? [],
    keys: current.credentials.filter((k) => k.auth === "api-key" && !isSandbox(k.kind)),
  };
  const addKey = current?.canManage ? () => setEditing(endpoint) : undefined;
  const editor =
    current?.canManage && editing === endpoint
      ? {
          org: org.login,
          kind: current.keyProviders?.some((p) => p.id === "openrouter")
            ? ("openrouter" as const)
            : ("openai" as const),
          ...(current.keyProviders && { keyProviders: current.keyProviders }),
          bedrockExternalId: current.bedrockExternalId ?? null,
          onCancel: () => setEditing(""),
          async onSave(draft: CredentialDraft) {
            if (draft.endpoint)
              throw new Error("Code Review requires a hosted key without an endpoint override.");
            const saved = await evaluationRequest<CredentialInfo>(endpoint, draft);
            setData((previous) =>
              previous?.endpoint === endpoint
                ? { ...previous, credentials: [...previous.credentials, saved] }
                : previous,
            );
            setEditing("");
            void setup.refresh();
          },
        }
      : undefined;
  return { options, error, addKey, editor };
}

/** Only hosted API keys: an endpoint override can change where repository code goes. */
export const hostedReviewKeys = (keys: CredentialInfo[]) =>
  keys.filter((key) => key.kind !== "custom" && !key.endpoint);

export const isReviewTextModel = (model: CatalogModel) =>
  !/(?:-search|:online|perplexity\/sonar)/i.test(`${model.id} ${model.model}`);
