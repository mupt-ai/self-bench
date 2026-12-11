#!/usr/bin/env node

import { packageExport } from "../export-package.js";

const operation = process.argv[2];
switch (operation) {
  case "export":
    await packageExport();
    break;
  default:
    throw Error("Unknown task operation");
}
