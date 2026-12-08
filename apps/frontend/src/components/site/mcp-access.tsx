"use client";

import { type ReactNode } from "react";
import { ArrowRight, Download, Globe } from "@phosphor-icons/react";
import { Button, ButtonIcon } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

const NPM_URL = "https://www.npmjs.com/package/@amber-pactline/mcp";
const MCP_DOCS_URL = "https://github.com/Anchal-T/Pactline#readme";
const MCP_HTTP_URL = "https://13-201-190-82.sslip.io/api/mcp";

export function McpAccess({ children }: { children: ReactNode }) {
  return (
    <Dialog>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="max-w-[700px] max-h-[85vh] overflow-y-auto p-6 sm:p-8">
        <DialogHeader>
          <DialogTitle>Access Pactline via MCP</DialogTitle>
          <DialogDescription>
            The Pactline MCP server exposes 11 read-only procurement specialists to AI agents like Amber. Connect via HTTP or install the npm package for stdio.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4 py-2">
          <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface/50 p-4">
            <div className="flex items-center gap-2">
              <Globe size={18} weight="duotone" className="text-brand" />
              <span className="font-medium text-ink">HTTP endpoint (recommended)</span>
            </div>
            <code className="rounded-md bg-background px-3 py-2 text-sm text-ink-2 break-all">
              {MCP_HTTP_URL}
            </code>
            <div className="rounded-md bg-background px-3 py-2 text-sm text-ink-2">
              <p className="mb-2">Add to your MCP client:</p>
              <pre className="whitespace-pre-wrap break-words">
{`{
  "mcpServers": {
    "pactline": {
      "type": "http",
      "url": "${MCP_HTTP_URL}"
    }
  }
}`}
              </pre>
            </div>
          </div>

          <div className="flex flex-col gap-2 rounded-xl border border-line bg-surface/50 p-4">
            <div className="flex items-center gap-2">
              <Download size={18} weight="duotone" className="text-brand" />
              <span className="font-medium text-ink">npm package (stdio)</span>
            </div>
            <code className="rounded-md bg-background px-3 py-2 text-sm text-ink-2">
              npx -y @amber-pactline/mcp
            </code>
            <div className="rounded-md bg-background px-3 py-2 text-sm text-ink-2">
              <p className="mb-2">Or configure for stdio:</p>
              <pre className="whitespace-pre-wrap break-words">
{`{
  "mcpServers": {
    "pactline": {
      "command": "npx",
      "args": ["-y", "@amber-pactline/mcp"]
    }
  }
}`}
              </pre>
            </div>
            <Button asChild variant="secondary" size="sm" className="w-fit">
              <a href={NPM_URL} target="_blank" rel="noopener noreferrer">
                View on npm
                <ButtonIcon>
                  <ArrowRight size={14} weight="bold" />
                </ButtonIcon>
              </a>
            </Button>
          </div>

          <div className="flex flex-col gap-2">
            <Button asChild variant="ghost" size="sm" className="w-fit">
              <a href={MCP_DOCS_URL} target="_blank" rel="noopener noreferrer">
                Full documentation on GitHub
                <ButtonIcon>
                  <ArrowRight size={14} weight="bold" />
                </ButtonIcon>
              </a>
            </Button>
          </div>

          <div className="rounded-xl border border-line bg-surface/50 p-4">
            <p className="text-sm text-ink-2">
              <span className="font-medium text-ink">Available tools:</span> Investigation, vendor prequalification, quote leveling, lead-time forecasting, submittal compliance, receipt verification, delivery risk assessment, equivalent pump search, recovery planning, incident state query, and decision history.
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
