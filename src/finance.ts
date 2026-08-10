import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { AccessContext } from "./auth.js";
import type { FinanceContextConfig } from "./config.js";

export type AccountRow = {
  account_name: string;
  account_subtype: string | null;
  account_type: string;
  current_available_balance_cents: number | null;
  current_ledger_balance_cents: number | null;
  currency: string;
  id: string;
  institution_name: string | null;
  last_balance_refreshed_at: string | null;
  last_four: string | null;
  supports_balances: boolean;
  supports_transactions: boolean;
  teller_status: string;
};

export type ApprovalRequestRow = {
  created_at: string;
  id: string;
  proposed_payload: Record<string, unknown>;
  request_type: string;
  status: string;
  target_id: string;
  updated_at: string;
};

export type RuleDraftRow = {
  action_json: Record<string, unknown>;
  created_at: string;
  id: string;
  matcher_json: Record<string, unknown>;
  name: string;
  preview_json: Record<string, unknown> | null;
  status: string;
  updated_at: string;
};

export type TransactionRow = {
  amount_cents: number;
  category: string | null;
  category_label: string | null;
  clean_name: string | null;
  created_at: string;
  id: string;
  is_income: boolean;
  is_recurring: boolean;
  manually_corrected: boolean;
  needs_review: boolean;
  raw_description: string;
  recurring_group_id: string | null;
  teller_counterparty_name: string | null;
  teller_enrollment_id: string | null;
  transaction_date: string;
  transaction_status: string | null;
};

type EnrollmentRow = {
  disconnect_reason: string | null;
  id: string;
  institution_name: string | null;
  last_successful_sync_at: string | null;
  status: string;
  teller_enrollment_id: string;
  updated_at: string;
};

type SyncJobRow = {
  created_at: string;
  enrollment_id: string;
  error_code: string | null;
  error_message: string | null;
  finished_at: string | null;
  id: string;
  started_at: string | null;
  status: string;
  trigger_source: string;
};

type ActivityEventRow = {
  action: string;
  actor_name: string | null;
  actor_type: string;
  client_id: string | null;
  created_at: string;
  id: string;
  object_id: string | null;
  object_type: string;
  payload_json: Record<string, unknown>;
  tool_name: string | null;
};

type FinancialMemoryRow = {
  approved_by_user: boolean;
  created_at: string;
  id: string;
  key: string;
  source: string;
  status: string;
  updated_at: string;
  value_json: Record<string, unknown>;
};

type ClassificationEventRow = {
  confidence: string | null;
  created_at: string;
  id: string;
  new_category: string | null;
  new_clean_name: string | null;
  old_category: string | null;
  old_clean_name: string | null;
  reason: string | null;
  source: string;
};

type TransactionSearchInput = {
  category?: string;
  endDate?: string;
  includePending?: boolean;
  limit: number;
  maxAmountCents?: number;
  minAmountCents?: number;
  needsReview?: boolean;
  offset: number;
  query?: string;
  startDate?: string;
};

type RuleMatcher = {
  category?: string;
  isIncome?: boolean;
  maxAmountCents?: number;
  merchantContains?: string;
  minAmountCents?: number;
};

export type FinanceDataContext = {
  access: AccessContext;
  supabase: SupabaseClient;
};

function createUserClient(config: FinanceContextConfig, access: AccessContext) {
  return createClient(config.supabaseUrl, config.supabaseKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${access.token}`,
      },
    },
  });
}

async function unwrap<T>(promise: PromiseLike<{ data: T | null; error: Error | null }>): Promise<T> {
  const { data, error } = await promise;

  if (error) {
    throw error;
  }

  return (data ?? null) as T;
}

export function createFinanceDataContext(
  config: FinanceContextConfig,
  access: AccessContext,
): FinanceDataContext {
  return {
    access,
    supabase: createUserClient(config, access),
  };
}

/**
 * The free-text `query` is interpolated into a PostgREST `.or(...)` filter
 * string. PostgREST parses commas as logical separators and
 * parentheses/backslashes/quotes as grammar, so raw user input can inject
 * additional filter conditions. RLS bounds the blast radius to the caller's
 * own rows, but a crafted value can still alter which of the user's rows
 * return or break the query. We strip the filter metacharacters and the
 * `ilike` wildcards, leaving a literal substring match.
 */
export function sanitizePostgrestLike(value: string): string {
  return value.replace(/[,()\\"'%*]/g, " ").trim();
}

function applyTransactionMatcher(
  transaction: TransactionRow,
  matcher: RuleMatcher,
): boolean {
  if (
    typeof matcher.category === "string" &&
    transaction.category !== matcher.category
  ) {
    return false;
  }

  if (
    typeof matcher.isIncome === "boolean" &&
    transaction.is_income !== matcher.isIncome
  ) {
    return false;
  }

  if (
    typeof matcher.minAmountCents === "number" &&
    transaction.amount_cents < matcher.minAmountCents
  ) {
    return false;
  }

  if (
    typeof matcher.maxAmountCents === "number" &&
    transaction.amount_cents > matcher.maxAmountCents
  ) {
    return false;
  }

  if (typeof matcher.merchantContains === "string" && matcher.merchantContains) {
    const haystack = [
      transaction.clean_name,
      transaction.raw_description,
      transaction.teller_counterparty_name,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    if (!haystack.includes(matcher.merchantContains.toLowerCase())) {
      return false;
    }
  }

  return true;
}

export async function fetchAccounts(
  context: FinanceDataContext,
  includeClosed = false,
): Promise<AccountRow[]> {
  let query = context.supabase
    .from("lumi_teller_accounts")
    .select(
      "id, institution_name, account_name, account_type, account_subtype, currency, last_four, teller_status, supports_transactions, supports_balances, current_available_balance_cents, current_ledger_balance_cents, last_balance_refreshed_at",
    )
    .order("institution_name", { ascending: true });

  if (!includeClosed) {
    query = query.eq("teller_status", "open");
  }

  return (await unwrap<AccountRow[]>(query)) ?? [];
}

export async function searchTransactions(
  context: FinanceDataContext,
  input: TransactionSearchInput,
): Promise<TransactionRow[]> {
  let query = context.supabase
    .from("lumi_transactions")
    .select(
      "id, transaction_date, raw_description, clean_name, amount_cents, category, category_label, teller_counterparty_name, is_income, is_recurring, recurring_group_id, needs_review, manually_corrected, created_at, transaction_status, teller_enrollment_id",
    )
    .order("transaction_date", { ascending: false })
    .range(input.offset, input.offset + input.limit - 1);

  if (input.startDate) {
    query = query.gte("transaction_date", input.startDate);
  }

  if (input.endDate) {
    query = query.lte("transaction_date", input.endDate);
  }

  if (input.category) {
    query = query.eq("category", input.category);
  }

  if (!input.includePending) {
    query = query.neq("transaction_status", "pending");
  }

  if (typeof input.needsReview === "boolean") {
    query = query.eq("needs_review", input.needsReview);
  }

  if (typeof input.minAmountCents === "number") {
    query = query.gte("amount_cents", input.minAmountCents);
  }

  if (typeof input.maxAmountCents === "number") {
    query = query.lte("amount_cents", input.maxAmountCents);
  }

  if (input.query) {
    const escaped = sanitizePostgrestLike(input.query);

    if (escaped) {
      query = query.or(
        `raw_description.ilike.%${escaped}%,clean_name.ilike.%${escaped}%,teller_counterparty_name.ilike.%${escaped}%`,
      );
    }
  }

  return (await unwrap<TransactionRow[]>(query)) ?? [];
}

export async function fetchTransactionsInRange(
  context: FinanceDataContext,
  startDate: string,
  endDate: string,
): Promise<TransactionRow[]> {
  return searchTransactions(context, {
    endDate,
    includePending: false,
    limit: 500,
    offset: 0,
    startDate,
  });
}

export async function fetchRecurringCharges(
  context: FinanceDataContext,
  limit: number,
): Promise<TransactionRow[]> {
  const query = context.supabase
    .from("lumi_transactions")
    .select(
      "id, transaction_date, raw_description, clean_name, amount_cents, category, category_label, teller_counterparty_name, is_income, is_recurring, recurring_group_id, needs_review, manually_corrected, created_at, transaction_status, teller_enrollment_id",
    )
    .eq("is_recurring", true)
    .eq("is_income", false)
    .order("transaction_date", { ascending: false })
    .limit(limit);

  return (await unwrap<TransactionRow[]>(query)) ?? [];
}

export async function fetchUncertainTransactions(
  context: FinanceDataContext,
  limit: number,
): Promise<TransactionRow[]> {
  const query = context.supabase
    .from("lumi_transactions")
    .select(
      "id, transaction_date, raw_description, clean_name, amount_cents, category, category_label, teller_counterparty_name, is_income, is_recurring, recurring_group_id, needs_review, manually_corrected, created_at, transaction_status, teller_enrollment_id",
    )
    .eq("needs_review", true)
    .order("transaction_date", { ascending: false })
    .limit(limit);

  return (await unwrap<TransactionRow[]>(query)) ?? [];
}

export async function fetchClassificationExplanation(
  context: FinanceDataContext,
  transactionId: string,
): Promise<{
  events: ClassificationEventRow[];
  transaction: TransactionRow | null;
}> {
  const [transaction, events] = await Promise.all([
    unwrap<TransactionRow | null>(
      context.supabase
        .from("lumi_transactions")
        .select(
          "id, transaction_date, raw_description, clean_name, amount_cents, category, category_label, teller_counterparty_name, is_income, is_recurring, recurring_group_id, needs_review, manually_corrected, created_at, transaction_status, teller_enrollment_id",
        )
        .eq("id", transactionId)
        .maybeSingle(),
    ),
    unwrap<ClassificationEventRow[]>(
      context.supabase
        .from("lumi_transaction_classification_events")
        .select(
          "id, source, old_category, new_category, old_clean_name, new_clean_name, confidence, reason, created_at",
        )
        .eq("transaction_id", transactionId)
        .order("created_at", { ascending: false }),
    ),
  ]);

  return {
    events: events ?? [],
    transaction,
  };
}

export async function fetchSyncStatus(
  context: FinanceDataContext,
  enrollmentId?: string,
): Promise<
  Array<{
    enrollment: EnrollmentRow;
    latestSyncJob: SyncJobRow | null;
  }>
> {
  let enrollmentQuery = context.supabase
    .from("lumi_teller_enrollments")
    .select(
      "id, teller_enrollment_id, institution_name, status, disconnect_reason, last_successful_sync_at, updated_at",
    )
    .order("updated_at", { ascending: false });

  if (enrollmentId) {
    enrollmentQuery = enrollmentQuery.eq("id", enrollmentId);
  }

  const enrollments = ((await unwrap<EnrollmentRow[]>(enrollmentQuery)) ?? []);

  if (enrollments.length === 0) {
    return [];
  }

  const syncJobs = ((await unwrap<SyncJobRow[]>(
    context.supabase
      .from("lumi_teller_sync_jobs")
      .select(
        "id, enrollment_id, status, trigger_source, started_at, finished_at, error_code, error_message, created_at",
      )
      .in(
        "enrollment_id",
        enrollments.map((row) => row.id),
      )
      .order("created_at", { ascending: false }),
  )) ?? []);

  const latestByEnrollment = new Map<string, SyncJobRow>();

  for (const job of syncJobs) {
    if (!latestByEnrollment.has(job.enrollment_id)) {
      latestByEnrollment.set(job.enrollment_id, job);
    }
  }

  return enrollments.map((enrollment) => ({
    enrollment,
    latestSyncJob: latestByEnrollment.get(enrollment.id) ?? null,
  }));
}

export async function fetchRecentActivity(
  context: FinanceDataContext,
  limit: number,
  actorType?: string,
): Promise<ActivityEventRow[]> {
  let query = context.supabase
    .from("lumi_mcp_activity_events")
    .select(
      "id, actor_type, actor_name, client_id, tool_name, action, object_type, object_id, payload_json, created_at",
    )
    .order("created_at", { ascending: false })
    .limit(limit);

  if (actorType) {
    query = query.eq("actor_type", actorType);
  }

  return (await unwrap<ActivityEventRow[]>(query)) ?? [];
}

export async function logActivity(
  context: FinanceDataContext,
  input: {
    action: string;
    objectId?: string | null;
    objectType: string;
    payload?: Record<string, unknown>;
    toolName: string;
  },
): Promise<void> {
  await unwrap(
    context.supabase.from("lumi_mcp_activity_events").insert({
      action: input.action,
      actor_name: context.access.claims.email ?? context.access.userId,
      actor_type: "agent",
      client_id: context.access.clientId,
      object_id: input.objectId ?? null,
      object_type: input.objectType,
      payload_json: input.payload ?? {},
      tool_name: input.toolName,
      user_id: context.access.userId,
    }),
  );
}

export async function listFinancialMemory(
  context: FinanceDataContext,
  status?: string,
): Promise<FinancialMemoryRow[]> {
  let query = context.supabase
    .from("lumi_mcp_financial_memory")
    .select(
      "id, key, value_json, status, source, approved_by_user, created_at, updated_at",
    )
    .order("updated_at", { ascending: false });

  if (status) {
    query = query.eq("status", status);
  }

  return (await unwrap<FinancialMemoryRow[]>(query)) ?? [];
}

export async function createFinancialMemoryRequest(
  context: FinanceDataContext,
  key: string,
  valueJson: Record<string, unknown>,
): Promise<{ approvalRequestId: string; memory: FinancialMemoryRow }> {
  const memory = await unwrap<FinancialMemoryRow>(
    context.supabase
      .from("lumi_mcp_financial_memory")
      .insert({
        key,
        source: "agent",
        status: "pending_approval",
        user_id: context.access.userId,
        value_json: valueJson,
      })
      .select(
        "id, key, value_json, status, source, approved_by_user, created_at, updated_at",
      )
      .single(),
  );
  const approvalRequest = await unwrap<ApprovalRequestRow>(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .insert({
        proposed_payload: {
          action: "memory_write",
          key,
          value_json: valueJson,
        },
        request_type: "memory_write",
        target_id: memory.id,
        user_id: context.access.userId,
      })
      .select("id, request_type, target_id, status, proposed_payload, created_at, updated_at")
      .single(),
  );

  return {
    approvalRequestId: approvalRequest.id,
    memory,
  };
}

export async function createMemoryDeletionRequest(
  context: FinanceDataContext,
  memoryId: string,
): Promise<ApprovalRequestRow> {
  return unwrap<ApprovalRequestRow>(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .insert({
        proposed_payload: {
          action: "memory_delete",
        },
        request_type: "memory_write",
        target_id: memoryId,
        user_id: context.access.userId,
      })
      .select("id, request_type, target_id, status, proposed_payload, created_at, updated_at")
      .single(),
  );
}

export async function createRuleDraft(
  context: FinanceDataContext,
  name: string,
  matcherJson: Record<string, unknown>,
  actionJson: Record<string, unknown>,
): Promise<RuleDraftRow> {
  return unwrap<RuleDraftRow>(
    context.supabase
      .from("lumi_mcp_rule_drafts")
      .insert({
        action_json: actionJson,
        matcher_json: matcherJson,
        name,
        status: "draft",
        user_id: context.access.userId,
      })
      .select("id, name, status, matcher_json, action_json, preview_json, created_at, updated_at")
      .single(),
  );
}

export async function previewRuleImpact(
  context: FinanceDataContext,
  ruleDraftId: string,
  limit: number,
): Promise<{ matchedTransactions: TransactionRow[]; rule: RuleDraftRow | null }> {
  const rule = await unwrap<RuleDraftRow | null>(
    context.supabase
      .from("lumi_mcp_rule_drafts")
      .select("id, name, status, matcher_json, action_json, preview_json, created_at, updated_at")
      .eq("id", ruleDraftId)
      .maybeSingle(),
  );

  if (!rule) {
    return {
      matchedTransactions: [],
      rule: null,
    };
  }

  const transactions = await searchTransactions(context, {
    includePending: true,
    limit: 200,
    offset: 0,
  });
  const matcher = (rule.matcher_json ?? {}) as RuleMatcher;
  const matchedTransactions = transactions
    .filter((transaction) => applyTransactionMatcher(transaction, matcher))
    .slice(0, limit);

  return {
    matchedTransactions,
    rule,
  };
}

export async function listRuleDrafts(
  context: FinanceDataContext,
  status?: string,
): Promise<RuleDraftRow[]> {
  let query = context.supabase
    .from("lumi_mcp_rule_drafts")
    .select("id, name, status, matcher_json, action_json, preview_json, created_at, updated_at")
    .order("updated_at", { ascending: false });

  if (status) {
    query = query.eq("status", status);
  }

  return (await unwrap<RuleDraftRow[]>(query)) ?? [];
}

export async function submitApprovalRequest(
  context: FinanceDataContext,
  requestType: string,
  targetId: string,
  proposedPayload: Record<string, unknown>,
): Promise<ApprovalRequestRow> {
  return unwrap<ApprovalRequestRow>(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .insert({
        proposed_payload: proposedPayload,
        request_type: requestType,
        target_id: targetId,
        user_id: context.access.userId,
      })
      .select("id, request_type, target_id, status, proposed_payload, created_at, updated_at")
      .single(),
  );
}

export async function fetchApprovalRequest(
  context: FinanceDataContext,
  approvalRequestId: string,
): Promise<ApprovalRequestRow | null> {
  return unwrap<ApprovalRequestRow | null>(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .select("id, request_type, target_id, status, proposed_payload, created_at, updated_at")
      .eq("id", approvalRequestId)
      .maybeSingle(),
  );
}

export async function approvePendingChange(
  context: FinanceDataContext,
  approvalRequest: ApprovalRequestRow,
): Promise<void> {
  await unwrap(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .update({
        approved_at: new Date().toISOString(),
        status: "approved",
      })
      .eq("id", approvalRequest.id),
  );

  if (approvalRequest.request_type === "memory_write") {
    const action = approvalRequest.proposed_payload.action;

    if (action === "memory_delete") {
      await unwrap(
        context.supabase
          .from("lumi_mcp_financial_memory")
          .update({
            approved_by_user: true,
            status: "deleted",
          })
          .eq("id", approvalRequest.target_id),
      );
      return;
    }

    await unwrap(
      context.supabase
        .from("lumi_mcp_financial_memory")
        .update({
          approved_by_user: true,
          status: "active",
        })
        .eq("id", approvalRequest.target_id),
    );
    return;
  }

  if (approvalRequest.request_type === "rule_activate") {
    await unwrap(
      context.supabase
        .from("lumi_mcp_rule_drafts")
        .update({ status: "active" })
        .eq("id", approvalRequest.target_id),
    );
    return;
  }

  if (approvalRequest.request_type === "rule_pause") {
    await unwrap(
      context.supabase
        .from("lumi_mcp_rule_drafts")
        .update({ status: "paused" })
        .eq("id", approvalRequest.target_id),
    );
    return;
  }

  if (
    approvalRequest.request_type === "rule_reject" ||
    approvalRequest.request_type === "rule_delete"
  ) {
    await unwrap(
      context.supabase
        .from("lumi_mcp_rule_drafts")
        .update({ status: "rejected" })
        .eq("id", approvalRequest.target_id),
    );
  }
}

export async function rejectPendingChange(
  context: FinanceDataContext,
  approvalRequest: ApprovalRequestRow,
  reason?: string,
): Promise<void> {
  await unwrap(
    context.supabase
      .from("lumi_mcp_approval_requests")
      .update({
        proposed_payload: {
          ...approvalRequest.proposed_payload,
          rejection_reason: reason ?? null,
        },
        rejected_at: new Date().toISOString(),
        status: "rejected",
      })
      .eq("id", approvalRequest.id),
  );

  if (approvalRequest.request_type === "memory_write") {
    await unwrap(
      context.supabase
        .from("lumi_mcp_financial_memory")
        .update({ status: "rejected" })
        .eq("id", approvalRequest.target_id),
    );
    return;
  }

  if (
    approvalRequest.request_type === "rule_activate" ||
    approvalRequest.request_type === "rule_pause" ||
    approvalRequest.request_type === "rule_reject" ||
    approvalRequest.request_type === "rule_delete"
  ) {
    await unwrap(
      context.supabase
        .from("lumi_mcp_rule_drafts")
        .update({ status: "rejected" })
        .eq("id", approvalRequest.target_id),
    );
  }
}
