import { useEffect, useState } from "react";
import type { CredentialInfo } from "../../../../src/db/credentials";
import type { CatalogModel } from "../../../../src/gateway/catalog";
import { requestJson } from "../api";
import { isSandbox } from "../credentials/credential-presentation";
import { useEvaluationScope } from "../evaluation/useEvaluationScope";
import { useOrg } from "../shell/SiteLayout";

export type ReviewModel = { credentialId: string; model: string };
export const emptyModel: ReviewModel = { credentialId: "", model: "" };

export function useReviewModels() {
  const { org } = useOrg();
  const { url } = useEvaluationScope();
  const [options, setOptions] = useState<{ keys: CredentialInfo[]; models: CatalogModel[] }>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([
      requestJson<{ credentials: CredentialInfo[] }>(
        `/api/orgs/${encodeURIComponent(org.login)}/credentials`,
      ),
      requestJson<{ models: CatalogModel[] }>(`${url}/catalog`),
    ]).then(
      ([{ credentials }, { models }]) => {
        if (live)
          setOptions({
            keys: credentials.filter((k) => k.auth === "api-key" && !isSandbox(k.kind)),
            models,
          });
      },
      (cause: Error) => live && setError(cause.message),
    );
    return () => {
      live = false;
    };
  }, [org.login, url]);
  return { options, error };
}

/** Only hosted API keys: an endpoint override can change where repository code goes. */
export const hostedReviewKeys = (keys: CredentialInfo[]) =>
  keys.filter((key) => key.kind !== "custom" && !key.endpoint);

export const isReviewTextModel = (model: CatalogModel) =>
  !/(?:-search|:online|perplexity\/sonar)/i.test(`${model.id} ${model.model}`);
