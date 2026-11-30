// pactline_forecast_lead_time — S5 Lead-Time Forecast specialist over MCP. Read-only.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { specialistEnvelopeShape } from "@pactline/domain";
import {
  ForecastLeadTimeInputSchema,
  LeadTimeForecastSchema,
  chatQuoteLeadTimeModel,
  forecastLeadTimeSpecialist,
  type ForecastLeadTimeDeps,
} from "@pactline/agent-workers";

export function registerForecastLeadTimeTool(server: McpServer, deps: () => ForecastLeadTimeDeps): void {
  server.registerTool(
    "pactline_forecast_lead_time",
    {
      title: "Forecast a realistic lead-time range",
      description:
        "When will it realistically arrive, as an honest range? Split-conformal p50/80%/95% intervals around a confirmed " +
        "quote (shifted by the vendor's own slip history), or a verified market-report prior when there is no quote. " +
        "Abstains instead of inventing a lead time; reports measured held-out coverage. Read-only.",
      inputSchema: ForecastLeadTimeInputSchema.innerType().shape,
      outputSchema: specialistEnvelopeShape(LeadTimeForecastSchema),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const envelope = await forecastLeadTimeSpecialist(args, deps());
      return { content: [{ type: "text", text: JSON.stringify(envelope) }], structuredContent: envelope as unknown as Record<string, unknown> };
    },
  );
}

/** The quote lead-time model when an API key is configured; otherwise quote text is reported as unread. */
export function optionalQuoteModel(): ForecastLeadTimeDeps["model"] {
  return process.env.OPENAI_API_KEY ? chatQuoteLeadTimeModel() : undefined;
}
