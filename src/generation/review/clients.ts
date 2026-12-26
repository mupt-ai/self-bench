import type { Client } from "@temporalio/client";
import type { Vault } from "../../db/vault.js";
import { datasetClient } from "./client.js";

/** The review generation clients the API hands to its pull request routes. */
export function reviewClients(client: Client, taskQueue: string, vault: Vault) {
  return {
    datasets: datasetClient(client, taskQueue, vault),
  };
}
