import { randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express, { type Request, type Response } from "express";
import { z } from "zod";

import {
  AuthorizationError,
  assertSessionOwner,
  createTokenVerifier,
  requirePermission,
  type AccessContext,
} from "./auth.js";
import { loadConfig } from "./config.js";
import {
  approvePendingChange,
  createFinanceDataContext,
  createFinancialMemoryRequest,
  createMemoryDeletionRequest,
  createRuleDraft,
  fetchAccounts,
  fetchApprovalRequest,
  fetchClassificationExplanation,
  fetchRecurringCharges,
  fetchRecentActivity,
  fetchSyncStatus,
  fetchTransactionsInRange,
  fetchUncertainTransactions,
  listFinancialMemory,
  listRuleDrafts,
  logActivity,
  previewRuleImpact,
  rejectPendingChange,
  searchTransactions,
  submitApprovalRequest,
  type TransactionRow,
} from "./finance.js";

const config = loadConfig();
const verifyAccessToken = createTokenVerifier(config);
const app = createMcpExpressApp({
  allowedHosts: config.allowedHosts,
  host: config.host,
});
const transports = new Map<
  string,
  { access: AccessContext; transport: StreamableHTTPServerTransport }
>();

function toolText(summary: string, structuredContent: Record<string, unknown>) {
  return {
    content: [
      {
        type: "text" as const,
        text: summary,
      },
    ],
    structuredContent,
  };
}

function summarizeTransactions(transactions: TransactionRow[]) {
  return transactions.map((transaction) => ({
    amount_cents: transaction.amount_cents,
    category: transaction.category,
    clean_name: transaction.clean_name,
    id: transaction.id,
    is_income: transaction.is_income,
    needs_review: transaction.needs_review,
    raw_description: transaction.raw_description,
    transaction_date: transaction.transaction_date,
  }));
}

function createServer(access: AccessContext) {
  const finance = createFinanceDataContext(config, access);
  const server = new McpServer(
    {
      name: "financecontext-mcp",
      version: "0.1.0",
      websiteUrl: "https://lumi.app",
    },
    {
      capabilities: {
        logging: {},
      },
    },
  );

  server.registerTool(
    "list_accounts",
    {
      annotations: {
        readOnlyHint: true,
      },
      description: "List the user's connected Teller-backed accounts.",
      inputSchema: {
        includeClosed: z.boolean().default(false),
      },
    },
    async ({ includeClosed }) => {
      const accounts = await fetchAccounts(finance, includeClosed);

      return toolText(`Found ${accounts.length} connected account(s).`, {
        accounts,
      });
    },
  );

  server.registerTool(
    "get_balance_summary",
    {
      annotations: { readOnlyHint: true },
      description: "Summarize current ledger and available balances across linked accounts.",
      inputSchema: {
        includeClosed: z.boolean().default(false),
      },
    },
    async ({ includeClosed }) => {
      const accounts = await fetchAccounts(finance, includeClosed);
      const totals = accounts.reduce(
        (
          accumulator: {
            available_balance_cents: number;
            ledger_balance_cents: number;
          },
          account,
        ) => ({
          available_balance_cents:
            accumulator.available_balance_cents +
            (account.current_available_balance_cents ?? 0),
          ledger_balance_cents:
            accumulator.ledger_balance_cents +
            (account.current_ledger_balance_cents ?? 0),
        }),
        {
          available_balance_cents: 0,
          ledger_balance_cents: 0,
        },
      );

      return toolText("Computed the latest balance summary.", {
        account_count: accounts.length,
        accounts,
        totals,
      });
    },
  );

  server.registerTool(
    "search_transactions",
    {
      annotations: { readOnlyHint: true },
      description: "Search transactions by text, category, amount, date range, or review status.",
      inputSchema: {
        category: z.string().optional(),
        endDate: z.string().optional(),
        includePending: z.boolean().default(true),
        limit: z.number().int().min(1).max(100).default(25),
        maxAmountCents: z.number().int().optional(),
        minAmountCents: z.number().int().optional(),
        needsReview: z.boolean().optional(),
        offset: z.number().int().min(0).default(0),
        query: z.string().optional(),
        startDate: z.string().optional(),
      },
    },
    async (input) => {
      const transactions = await searchTransactions(finance, input);

      return toolText(`Found ${transactions.length} matching transaction(s).`, {
        transactions: summarizeTransactions(transactions),
      });
    },
  );

  server.registerTool(
    "summarize_spend",
    {
      annotations: { readOnlyHint: true },
      description: "Summarize spending over a date range by category, merchant, or month.",
      inputSchema: {
        endDate: z.string(),
        groupBy: z.enum(["category", "merchant", "month"]).default("category"),
        limit: z.number().int().min(1).max(50).default(10),
        startDate: z.string(),
      },
    },
    async ({ endDate, groupBy, limit, startDate }) => {
      const transactions = (await fetchTransactionsInRange(finance, startDate, endDate)).filter(
        (transaction: TransactionRow) => !transaction.is_income,
      );
      const buckets = new Map<string, { total_cents: number; transaction_count: number }>();

      for (const transaction of transactions) {
        const key =
          groupBy === "category"
            ? transaction.category_label ?? transaction.category ?? "Uncategorized"
            : groupBy === "merchant"
              ? transaction.clean_name ??
                transaction.teller_counterparty_name ??
                transaction.raw_description
              : transaction.transaction_date.slice(0, 7);
        const current = buckets.get(key) ?? {
          total_cents: 0,
          transaction_count: 0,
        };

        current.total_cents += transaction.amount_cents;
        current.transaction_count += 1;
        buckets.set(key, current);
      }

      const summary = [...buckets.entries()]
        .map(([group, values]) => ({
          group,
          ...values,
        }))
        .sort((left, right) => right.total_cents - left.total_cents)
        .slice(0, limit);

      return toolText(`Summarized spend across ${summary.length} bucket(s).`, {
        end_date: endDate,
        group_by: groupBy,
        start_date: startDate,
        summary,
      });
    },
  );

  server.registerTool(
    "get_cashflow_summary",
    {
      annotations: { readOnlyHint: true },
      description: "Summarize income, spending, and net cashflow over a date range.",
      inputSchema: {
        endDate: z.string(),
        startDate: z.string(),
      },
    },
    async ({ endDate, startDate }) => {
      const transactions = await fetchTransactionsInRange(finance, startDate, endDate);
      const totals = transactions.reduce(
        (
          accumulator: { expense_cents: number; income_cents: number },
          transaction: TransactionRow,
        ) => {
          if (transaction.is_income) {
            accumulator.income_cents += transaction.amount_cents;
          } else {
            accumulator.expense_cents += transaction.amount_cents;
          }

          return accumulator;
        },
        {
          expense_cents: 0,
          income_cents: 0,
        },
      );

      return toolText("Computed cashflow totals for the requested range.", {
        end_date: endDate,
        expense_cents: totals.expense_cents,
        income_cents: totals.income_cents,
        net_cents: totals.income_cents - totals.expense_cents,
        start_date: startDate,
        transaction_count: transactions.length,
      });
    },
  );

  server.registerTool(
    "list_recurring_charges",
    {
      annotations: { readOnlyHint: true },
      description: "List the user's recurring charges and subscriptions.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ limit }) => {
      const transactions = await fetchRecurringCharges(finance, limit);

      return toolText(`Found ${transactions.length} recurring charge(s).`, {
        recurring_charges: summarizeTransactions(transactions),
      });
    },
  );

  server.registerTool(
    "list_uncertain_transactions",
    {
      annotations: { readOnlyHint: true },
      description: "List transactions still flagged for review or uncertain categorization.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(25),
      },
    },
    async ({ limit }) => {
      const transactions = await fetchUncertainTransactions(finance, limit);

      return toolText(`Found ${transactions.length} uncertain transaction(s).`, {
        transactions: summarizeTransactions(transactions),
      });
    },
  );

  server.registerTool(
    "explain_transaction_classification",
    {
      annotations: { readOnlyHint: true },
      description: "Explain how a transaction was classified and what changed over time.",
      inputSchema: {
        transactionId: z.string(),
      },
    },
    async ({ transactionId }) => {
      const explanation = await fetchClassificationExplanation(finance, transactionId);

      return toolText(
        explanation.transaction
          ? `Found ${explanation.events.length} classification event(s) for the transaction.`
          : "No transaction matched the requested ID.",
        {
          events: explanation.events,
          transaction: explanation.transaction,
        },
      );
    },
  );

  server.registerTool(
    "get_sync_status",
    {
      annotations: { readOnlyHint: true },
      description: "Report the latest Teller sync status for one or all enrollments.",
      inputSchema: {
        enrollmentId: z.string().optional(),
      },
    },
    async ({ enrollmentId }) => {
      const status = await fetchSyncStatus(finance, enrollmentId);

      return toolText(`Resolved sync status for ${status.length} enrollment(s).`, {
        enrollments: status,
      });
    },
  );

  server.registerTool(
    "list_recent_activity",
    {
      annotations: { readOnlyHint: true },
      description: "List recent FinanceContext MCP activity events recorded for the user.",
      inputSchema: {
        actorType: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(25),
      },
    },
    async ({ actorType, limit }) => {
      const activity = await fetchRecentActivity(finance, limit, actorType);

      return toolText(`Found ${activity.length} activity event(s).`, {
        activity,
      });
    },
  );

  server.registerTool(
    "remember_financial_preference",
    {
      description: "Create a pending-approval financial memory for the user.",
      inputSchema: {
        key: z.string().min(1),
        valueJson: z.record(z.string(), z.unknown()),
      },
    },
    async ({ key, valueJson }) => {
      requirePermission(access, "memory_write");

      const result = await createFinancialMemoryRequest(finance, key, valueJson);
      await logActivity(finance, {
        action: "memory_requested",
        objectId: result.memory.id,
        objectType: "financial_memory",
        payload: {
          approval_request_id: result.approvalRequestId,
          key,
        },
        toolName: "remember_financial_preference",
      });

      return toolText("Created a pending approval request for the financial memory.", {
        approval_request_id: result.approvalRequestId,
        memory: result.memory,
      });
    },
  );

  server.registerTool(
    "list_financial_memory",
    {
      annotations: { readOnlyHint: true },
      description: "List remembered financial preferences and facts.",
      inputSchema: {
        status: z.string().optional(),
      },
    },
    async ({ status }) => {
      const memory = await listFinancialMemory(finance, status);

      return toolText(`Found ${memory.length} memory record(s).`, {
        memory,
      });
    },
  );

  server.registerTool(
    "forget_financial_memory",
    {
      description: "Create a pending approval request to forget an existing financial memory.",
      inputSchema: {
        memoryId: z.string(),
      },
    },
    async ({ memoryId }) => {
      requirePermission(access, "memory_write");

      const request = await createMemoryDeletionRequest(finance, memoryId);
      await logActivity(finance, {
        action: "memory_delete_requested",
        objectId: memoryId,
        objectType: "financial_memory",
        payload: {
          approval_request_id: request.id,
        },
        toolName: "forget_financial_memory",
      });

      return toolText("Created a pending approval request to delete the memory.", {
        approval_request: request,
      });
    },
  );

  server.registerTool(
    "create_rule_draft",
    {
      description: "Create a draft rule that can later be previewed and approved.",
      inputSchema: {
        actionJson: z.record(z.string(), z.unknown()),
        matcherJson: z.record(z.string(), z.unknown()),
        name: z.string().min(1),
      },
    },
    async ({ actionJson, matcherJson, name }) => {
      requirePermission(access, "rules_draft");

      const draft = await createRuleDraft(finance, name, matcherJson, actionJson);
      await logActivity(finance, {
        action: "rule_draft_created",
        objectId: draft.id,
        objectType: "rule_draft",
        payload: {
          name,
        },
        toolName: "create_rule_draft",
      });

      return toolText("Created a new rule draft.", {
        rule_draft: draft,
      });
    },
  );

  server.registerTool(
    "preview_rule_impact",
    {
      annotations: { readOnlyHint: true },
      description: "Preview which recent transactions a draft rule would match.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(10),
        ruleDraftId: z.string(),
      },
    },
    async ({ limit, ruleDraftId }) => {
      const preview = await previewRuleImpact(finance, ruleDraftId, limit);

      return toolText(
        preview.rule
          ? `Preview matched ${preview.matchedTransactions.length} transaction(s).`
          : "No rule draft matched the requested ID.",
        {
          matched_transactions: summarizeTransactions(preview.matchedTransactions),
          rule: preview.rule,
        },
      );
    },
  );

  server.registerTool(
    "list_rule_drafts",
    {
      annotations: { readOnlyHint: true },
      description: "List rule drafts and approval-ready automation rules.",
      inputSchema: {
        status: z.string().optional(),
      },
    },
    async ({ status }) => {
      const drafts = await listRuleDrafts(finance, status);

      return toolText(`Found ${drafts.length} rule draft(s).`, {
        rule_drafts: drafts,
      });
    },
  );

  server.registerTool(
    "submit_approval_request",
    {
      description: "Create a user-facing approval request for a memory or rule change.",
      inputSchema: {
        proposedPayload: z.record(z.string(), z.unknown()),
        requestType: z.enum([
          "memory_write",
          "rule_activate",
          "rule_pause",
          "rule_reject",
          "rule_delete",
        ]),
        targetId: z.string(),
      },
    },
    async ({ proposedPayload, requestType, targetId }) => {
      requirePermission(access, "approvals_submit");

      const request = await submitApprovalRequest(
        finance,
        requestType,
        targetId,
        proposedPayload,
      );
      await logActivity(finance, {
        action: "approval_requested",
        objectId: request.id,
        objectType: "approval_request",
        payload: {
          request_type: requestType,
          target_id: targetId,
        },
        toolName: "submit_approval_request",
      });

      return toolText("Created a pending approval request.", {
        approval_request: request,
      });
    },
  );

  server.registerTool(
    "approve_pending_change",
    {
      description: "Approve a pending financial memory or rule change request.",
      inputSchema: {
        approvalRequestId: z.string(),
      },
    },
    async ({ approvalRequestId }) => {
      requirePermission(access, "approvals_decide");

      const request = await fetchApprovalRequest(finance, approvalRequestId);

      if (!request) {
        return toolText("No approval request matched the provided ID.", {
          approval_request: null,
        });
      }

      await approvePendingChange(finance, request);
      await logActivity(finance, {
        action: "approval_approved",
        objectId: approvalRequestId,
        objectType: "approval_request",
        payload: {
          request_type: request.request_type,
          target_id: request.target_id,
        },
        toolName: "approve_pending_change",
      });

      return toolText("Approved the pending change request.", {
        approval_request_id: approvalRequestId,
        status: "approved",
      });
    },
  );

  server.registerTool(
    "reject_pending_change",
    {
      description: "Reject a pending financial memory or rule change request.",
      inputSchema: {
        approvalRequestId: z.string(),
        reason: z.string().optional(),
      },
    },
    async ({ approvalRequestId, reason }) => {
      requirePermission(access, "approvals_decide");

      const request = await fetchApprovalRequest(finance, approvalRequestId);

      if (!request) {
        return toolText("No approval request matched the provided ID.", {
          approval_request: null,
        });
      }

      await rejectPendingChange(finance, request, reason);
      await logActivity(finance, {
        action: "approval_rejected",
        objectId: approvalRequestId,
        objectType: "approval_request",
        payload: {
          reason: reason ?? null,
          request_type: request.request_type,
          target_id: request.target_id,
        },
        toolName: "reject_pending_change",
      });

      return toolText("Rejected the pending change request.", {
        approval_request_id: approvalRequestId,
        status: "rejected",
      });
    },
  );

  return server;
}

function corsHeaders(response: Response) {
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Session-Id");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  response.setHeader("Access-Control-Allow-Origin", "*");
}

function unauthorized(response: Response, error: AuthorizationError) {
  response.setHeader(
    "WWW-Authenticate",
    `Bearer error="${error.message}", resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"`,
  );
  response.status(error.status).json({
    error: error.message,
  });
}

async function authenticateRequest(
  request: Request,
  response: Response,
): Promise<AccessContext | null> {
  try {
    const access = await verifyAccessToken(request.header("Authorization"));
    request.auth = access;
    return access;
  } catch (error) {
    if (error instanceof AuthorizationError) {
      unauthorized(response, error);
      return null;
    }

    // eslint-disable-next-line no-console
    console.error("Unexpected authentication failure:", error);
    response.status(500).json({
      error: "Authentication failed.",
    });
    return null;
  }
}

app.use((request, response, next) => {
  corsHeaders(response);

  if (request.method === "OPTIONS") {
    response.status(204).end();
    return;
  }

  next();
});

app.get("/health", (_request, response) => {
  response.json({
    ok: true,
    service: "financecontext-mcp",
    version: "0.1.0",
  });
});

app.get("/.well-known/oauth-protected-resource", (_request, response) => {
  response.json({
    authorization_servers: [config.authorizationServerIssuer],
    bearer_methods_supported: ["header"],
    resource: `${config.publicBaseUrl}/mcp`,
    scopes_supported: ["openid", "email", "profile", "phone"],
  });
});

app.post("/mcp", async (request, response) => {
  const access = await authenticateRequest(request, response);

  if (!access) {
    return;
  }

  const sessionId = request.header("mcp-session-id");

  try {
    let transport: StreamableHTTPServerTransport | undefined;

    if (sessionId) {
      const session = transports.get(sessionId);

      if (session) {
        assertSessionOwner(session.access.userId, access.userId);
        transport = session.transport;
      }
    } else if (isInitializeRequest(request.body)) {
      const server = createServer(access);
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          transports.set(newSessionId, {
            access,
            transport: transport!,
          });
        },
      });
      transport.onclose = () => {
        if (transport?.sessionId) {
          transports.delete(transport.sessionId);
        }
      };
      await server.connect(transport);
    }

    if (!transport) {
      response.status(400).json({
        error: "Missing valid MCP session.",
      });
      return;
    }

    await transport.handleRequest(request, response, request.body);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("MCP request handling failed:", error);
    response.status(500).json({
      error: "Internal MCP server error.",
    });
  }
});

app.get("/mcp", async (request, response) => {
  const access = await authenticateRequest(request, response);

  if (!access) {
    return;
  }

  const sessionId = request.header("mcp-session-id");

  if (!sessionId) {
    response.status(400).send("Missing MCP session ID.");
    return;
  }

  const session = transports.get(sessionId);

  if (!session) {
    response.status(404).send("Unknown MCP session.");
    return;
  }

  try {
    assertSessionOwner(session.access.userId, access.userId);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      unauthorized(response, error);
      return;
    }
    throw error;
  }

  await session.transport.handleRequest(request, response);
});

app.delete("/mcp", async (request, response) => {
  const access = await authenticateRequest(request, response);

  if (!access) {
    return;
  }

  const sessionId = request.header("mcp-session-id");

  if (!sessionId) {
    response.status(400).send("Missing MCP session ID.");
    return;
  }

  const session = transports.get(sessionId);

  if (!session) {
    response.status(404).send("Unknown MCP session.");
    return;
  }

  try {
    assertSessionOwner(session.access.userId, access.userId);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      unauthorized(response, error);
      return;
    }
    throw error;
  }

  await session.transport.handleRequest(request, response);
});

app.listen(config.port, config.host, () => {
  // eslint-disable-next-line no-console
  console.log(`FinanceContext MCP listening on http://${config.host}:${config.port}/mcp`);
});
