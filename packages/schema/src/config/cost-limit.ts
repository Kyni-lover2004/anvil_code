export * as ConfigCostLimit from "./cost-limit.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

const Usd = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export class Info extends Schema.Class<Info>("ConfigCostLimit.Info")({
  session_usd: Usd.pipe(optional).annotate({
    description:
      "Stop a session's execution before its next model step once its recorded cost reaches this many US dollars. The cost is local: the provider-reported charge when the endpoint returns one, otherwise the catalog pricing estimate. Unset disables the stop.",
  }),
}) {}
