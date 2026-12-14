import {
  publicToolContracts,
  resolveCustomerContextSearchInput,
  sourceTypes as toolSourceTypes,
} from "@outlit/tools"
import { defineCommand } from "citty"
import { authArgs } from "../args/auth"
import { customerFlagArgs, readCustomerSelector } from "../args/customer"
import { factIncludeArg, readFactIncludes } from "../args/fact-include"
import { rawFlagValue } from "../args/filters"
import { AGENT_JSON_HINT, outputArgs } from "../args/output"
import { SEARCH_PAGE_SIZE } from "../args/pagination"
import { getClientOrExit, runTool } from "../lib/api"
import { splitCsv } from "../lib/config"
import { outputError } from "../lib/output"
import { hiddenArg } from "../lib/strict-args"

const sourceTypeDescription = toolSourceTypes.join(", ")
const searchFilterProperties =
  publicToolContracts.outlit_search_customer_context.inputSchema.properties.filters.properties

export default defineCommand({
  meta: {
    name: "search",
    description: [
      "Search customer context using natural language.",
      "",
      "Performs a semantic search over grouped source and fact results.",
      "Use `outlit sources list` when you need deterministic source enumeration rather than semantic ranking.",
      "Optionally scope to a specific customer with --customer.",
      "",
      "Examples:",
      "  outlit search 'pricing objections last quarter'",
      "  outlit search 'churn risk signals' --customer acme.com",
      "  outlit search 'expansion opportunities' --limit 50 --json",
      "  outlit search 'support escalations' --after 2025-01-01T00:00:00Z --before 2025-03-31T23:59:59Z",
      "  outlit search 'renewal opportunities' --source-types call,opportunity",
      "  outlit search 'pricing' --customer acme.com --include quote",
      "",
      AGENT_JSON_HINT,
    ].join("\n"),
  },
  args: {
    ...authArgs,
    ...outputArgs,
    query: {
      type: "positional",
      description: "Natural language search query",
      required: true,
    },
    ...customerFlagArgs,
    "top-k": hiddenArg({ type: "string", description: "Compatibility spelling of --limit" }),
    limit: {
      type: "string",
      description: `Maximum number of results to return (1-${SEARCH_PAGE_SIZE.max}). Default: ${SEARCH_PAGE_SIZE.default}.`,
    },
    after: {
      type: "string",
      description: searchFilterProperties.after.description,
    },
    before: {
      type: "string",
      description: searchFilterProperties.before.description,
    },
    "source-types": {
      type: "string",
      description: `Comma-separated generic source type filter (${sourceTypeDescription})`,
    },
    ...factIncludeArg,
  },
  async run({ args, rawArgs }) {
    const json = !!args.json

    // Validate arguments before authenticating. --top-k is the previously published spelling of
    // --limit: still accepted and read from the raw arguments, but hidden from help.
    const flag = args.limit === undefined ? "top-k" : "limit"
    const rawLimit = args.limit ?? rawFlagValue(rawArgs, "top-k")
    const limit = rawLimit === undefined ? undefined : Number(rawLimit)
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_PAGE_SIZE.max)
    ) {
      return outputError(
        {
          message: `--${flag} must be an integer between 1 and ${SEARCH_PAGE_SIZE.max}`,
          code: "invalid_input",
        },
        json,
      )
    }

    const sourceTypes = args["source-types"]
      ? splitCsv(args["source-types"])
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined

    const include = readFactIncludes(args.include, json)

    const resolved = resolveCustomerContextSearchInput({
      query: args.query,
      customer: readCustomerSelector(args, json),
      limit,
      after: args.after,
      before: args.before,
      sourceTypes,
    })

    if (!resolved.ok) {
      return outputError(
        {
          message: resolved.message,
          code: "invalid_input",
        },
        json,
      )
    }

    const client = await getClientOrExit(args["api-key"], json)

    return runTool(
      client,
      publicToolContracts.outlit_search_customer_context.toolName,
      include ? { ...resolved.request, include } : resolved.request,
      json,
    )
  },
})
