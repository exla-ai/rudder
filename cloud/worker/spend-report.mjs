// spendReport's process (spend-usage.mjs): options as JSON on stdin, the report on stdout.
import fs from "node:fs";

import { buildSpendReport } from "./spend-usage.mjs";

process.stdout.write(JSON.stringify(await buildSpendReport(JSON.parse(fs.readFileSync(0, "utf8")))));
