// Minimal MCP “hello” server with one test tool

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const toolNames: string[] = [];

// === PTAB API base ===
const PTAB_BASE = "https://developer.uspto.gov/ptab-api";

// Small fetch helper with error handling
async function getJson(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} for ${url} — ${text.slice(0, 300)}`);
  }
  return res.json();
}


// 1) Make the server (name + version just identify it to clients)
const server = new McpServer({
  name: "ptab-mcp-server",
  version: "0.0.1",
});

// 2a) Register a simple tool: ping -> pong
server.registerTool(
  "ping",
  {
    title: "Ping tool",
    description: "Responds with 'pong' to test connectivity",
    // zod schema: one optional string param called message
    inputSchema: { message: z.string().optional() },
  },
  // handler gets typed args: { message?: string }
  async ({ message }) => {
    const text = message ? `pong: ${message}` : "pong";
    return {
      // MCP tools return a "content" array; simplest is one text item
      content: [{ type: "text", text }],
    };
  }
);

toolNames.push("ping");

// 2b) Register a second simple tool: echo -> returns the same text (optionally uppercased)
server.registerTool(
  "echo",
  {
    title: "Echo tool",
    description: "Returns the same text you send. Set 'shout' to true to uppercase it.",
    inputSchema: {
      text: z.string().describe("The text to echo back"),
      shout: z.boolean().optional().describe("If true, returns UPPERCASE")
    }
  },
  async ({ text, shout }) => {
    const out = shout ? text.toUpperCase() : text;
    return {
      content: [{ type: "text", text: out }]
    };
  }
);
toolNames.push("echo");


// 2c) Register a real tool: search-decisions (DH: proceedings as a working baseline)
server.registerTool(
  "search-decisions",
  {
    title: "Search PTAB decisions (baseline via proceedings)",
    description:
      "Temporary baseline using DH /ptab-api/proceedings. Filters by filing date range; returns first 10 rows.",
    inputSchema: {
      start_date: z.string().describe("Start date in YYYY-MM-DD"),
      end_date: z.string().describe("End date in YYYY-MM-DD"),
      topic: z.string().optional().describe("Optional keyword like 'semiconductor' (client-side filter for now)")
    }
  },
  async ({ start_date, end_date, topic }) => {
    console.log("search-decisions called with:", { start_date, end_date, topic });

    // 1) hit a live DH endpoint that returns JSON today
    const url = `${PTAB_BASE}/proceedings`;

    try {
      const data = await getJson(url);

      // Expected DH shape (example): { aggregationData: {...}, results: [ {...}, ... ] }
      const results: any[] = Array.isArray(data?.results) ? data.results : [];

      // 2) normalize dates and filter by filing date window (YYYY-MM-DD strings)
      const from = new Date(start_date);
      const to = new Date(end_date);

      function inRange(dstr?: string) {
        if (!dstr) return false;
        // DH samples show "MM-DD-YYYY" or similar; try both parsers
        // try MM-DD-YYYY
        const mdy = /^(\d{2})-(\d{2})-(\d{4})$/.exec(dstr);
        let dt: Date | null = null;
        if (mdy) {
          const [_, mm, dd, yyyy] = mdy;
          dt = new Date(`${yyyy}-${mm}-${dd}T00:00:00Z`);
        } else {
          // fallback: Date(...) best effort
          const t = Date.parse(dstr);
          if (!Number.isNaN(t)) dt = new Date(t);
        }
        if (!dt) return false;
        return dt >= from && dt <= to;
      }

      // 3) crude topic filter on a few common fields (best effort)
      const topicLC = topic?.toLowerCase();
      function matchesTopic(row: any) {
        if (!topicLC) return true;
        const hay = [
          row?.proceedingNumber,
          row?.proceedingStatusCategory,
          row?.petitionerName,
          row?.patentOwnerName,
          row?.technologyCenter,
          row?.caseTitle,
          row?.caption,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(topicLC);
      }

      // 4) map a concise view
      const mapped = results
        .filter((r) => inRange(r?.proceedingFilingDate))
        .filter(matchesTopic)
        .map((r) => {
          const filing = r?.proceedingFilingDate ?? null; // often "MM-DD-YYYY"
          const number = r?.proceedingNumber ?? "(no number)";
          const status = r?.proceedingStatusCategory ?? "(no status)";
          // Best-guess detail URL for humans: the PTAB Open Data UI deep link if present; otherwise a search link
          const detailUrl =
            r?.detailUrl ||
            `https://developer.uspto.gov/ptab-web/#/search/proceedings?proceedingNumber=${encodeURIComponent(
              number
            )}`;

          return {
            id: number,
            date: filing,
            title: `${number} — ${status}`,
            url: detailUrl,
          };
        });

      const top = mapped.slice(0, 10);

      const lines: string[] = [];
      lines.push(
        `PTAB (DH) proceedings ${start_date} → ${end_date}${
          topic ? ` (topic: ${topic})` : ""
        }:`
      );
      if (top.length === 0) {
        lines.push("No rows matched that range/topic.");
      } else {
        for (const r of top) {
          lines.push(`• ${r.date ?? "????"} — ${r.title}\n   ${r.url}`);
        }
        if (mapped.length > top.length) {
          lines.push(`…and ${mapped.length - top.length} more.`);
        }
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err: any) {
      const msg = err?.message || "Unknown error calling PTAB DH endpoint";
      return {
        content: [
          {
            type: "text",
            text: `PTAB (DH) proceedings request failed.\nURL: ${url}\nError: ${msg}`,
          },
        ],
      };
    }
  }
);
toolNames.push("search-decisions");
    

// 2d) Register a placeholder tool: vector-query
server.registerTool(
  "vector-query",
  {
    title: "Semantic vector search over PTAB chunks",
    description: "Search your local embeddings by semantic similarity and return top-k chunks",
    inputSchema: {
      query: z.string().describe("User query, e.g., 'semiconductor lithography yield'"),
      k: z.number().int().positive().max(50).default(5).describe("How many results to return (default 5)")
    }
  },
  async ({ query, k }) => {
    // For now, just log inputs and return a fake response
    console.log("vector-query called with:", { query, k });
    return {
      content: [
        {
          type: "text",
          text: `Pretend vector search: top ${k ?? 5} hits for: "${query}".`
        }
      ]
    };
  }
);

toolNames.push("vector-query");

// 3) Connect the server to a transport (stdio is simplest for local dev)
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.log(`MCP server is running (stdio). Tools: ${toolNames.join(", ") || "(none)"}`);
}

main().catch((err) => {
  console.error("Failed to start MCP server:", err);
});


