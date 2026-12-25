import { createHash } from "node:crypto";
import { defineTool, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const DEFAULT_MAX_CHARS = 12_000;

export interface FetchWebToolOptions {
  readonly maxChars?: number;
}

/**
 * Strips script, style, comments, and HTML tags from raw HTML into bounded plain text.
 */
export function stripHtmlToText(html: string, maxChars = DEFAULT_MAX_CHARS): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  const textOnly = withoutBlocks
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();

  if (textOnly.length <= maxChars) {
    return textOnly;
  }
  return `${textOnly.slice(0, maxChars)}...`;
}

export function createFetchWebTool(options: FetchWebToolOptions = {}) {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  return defineTool({
    name: "fetch_web",
    description: "Fetch an HTTP or HTTPS article URL and return bounded plain text.",
    parameters: obj({
      url: str({ description: "HTTP or HTTPS URL to fetch." }),
    }),
    replay: "safe",
    async execute(args, _api, context): Promise<ToolExecutionResult> {
      let parsed: URL;
      try {
        parsed = new URL(args.url);
      } catch {
        return {
          isError: true,
          output: [{ type: "text", text: `Invalid URL: ${args.url}` }],
        };
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return {
          isError: true,
          output: [{ type: "text", text: `Blocked unsupported protocol: ${parsed.protocol}` }],
        };
      }

      const response = await fetch(parsed.toString(), {
        method: "GET",
        headers: { accept: "text/html, text/plain, application/json;q=0.9" },
        signal: context.abortSignal,
      });

      if (!response.ok) {
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `HTTP ${response.status} fetching ${parsed.toString()}`,
            },
          ],
        };
      }

      const raw = await response.text();
      const text = stripHtmlToText(raw, maxChars);

      return {
        output: [{ type: "text", text }],
        details: {
          url: parsed.toString(),
          status: response.status,
          chars: text.length,
          etag: response.headers.get("etag"),
          lastModified: response.headers.get("last-modified"),
          contentSha256: createHash("sha256").update(text).digest("hex"),
        },
      };
    },
  });
}
