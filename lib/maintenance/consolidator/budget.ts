import { allowedEmails } from "../../auth";
import { getPool } from "../../db";
import { tasksEnabledAccountCount } from "../../tasks/feature";
import type { SpendPurpose } from "../../tasks/types";
import { type GatewayCall, gatewayRequest } from "../gateway";
import { failureDiagnostic } from "./diagnostics";
import { JEV_MODEL } from "./jev";

export const DAILY_BUDGET_NANO = 1_000_000_000;

export function dailyBudgetNano(accountCount: number) {
  if (!Number.isSafeInteger(accountCount) || accountCount < 1) return 0;
  return DAILY_BUDGET_NANO * accountCount;
}

/** Soft caps inside the pooled daily cap, in tenths (§8.4). */
export const SPEND_SHARE_TENTHS = { pages: 9, tasks: 1 } as const;
/** The nightly task phases share one quota. */
export const TASK_SPEND_PURPOSES: readonly SpendPurpose[] = ["task_keeper"];

/** Purposes whose recorded spend counts against `purpose`'s soft cap. */
export function spendPurposeGroup(
  purpose: SpendPurpose,
): readonly SpendPurpose[] {
  return purpose === "pages" ? ["pages"] : TASK_SPEND_PURPOSES;
}

/** Each account with the task manager on gives a tenth of its dollar to the
 * task phases; pages keep the rest. With every account on this is the 9:1
 * split, and with none on pages keep the whole cap (no task phase runs).
 */
export function purposeBudgetNano(
  purpose: SpendPurpose,
  accountCount: number,
  tasksAccountCount: number,
) {
  const tasks =
    (dailyBudgetNano(tasksAccountCount) / 10) * SPEND_SHARE_TENTHS.tasks;
  if (purpose !== "pages") return tasks;
  return Math.max(0, dailyBudgetNano(accountCount) - tasks);
}

export async function presentAccountCount() {
  const emails = allowedEmails();
  if (!emails.length) return 0;
  const { rows } = await getPool().query<{ count: number }>(
    `SELECT count(*)::int AS count FROM "user" WHERE lower(email) = ANY($1::text[])`,
    [emails],
  );
  return rows[0]?.count ?? 0;
}
export const EDITOR_MODEL = "deepseek/deepseek-v4.1-flash-1017";

type TokenPrice = Readonly<{ input: number; output: number }>;
const jevPrice: TokenPrice = { input: 42, output: 0 };
const nanoPerToken: ReadonlyMap<string, TokenPrice> = new Map([
  ["typesafe-ai/jev", jevPrice],
  [JEV_MODEL, jevPrice],
  [EDITOR_MODEL, { input: 150, output: 600 }],
]);

export class BudgetExhaustedError extends Error {
  constructor(readonly purpose: Exclude<SpendPurpose, "task_links"> = "pages") {
    super(
      purpose === "pages"
        ? "Daily consolidation budget exhausted"
        : "Daily task maintenance budget exhausted",
    );
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Estimate for the current text requests, including their JSON and framing. */
export function estimateSpendNano(body: unknown): number | null {
  const request = object(body);
  const price = nanoPerToken.get(String(request.model));
  if (!price) return null;
  const serialized = JSON.stringify(body);
  if (serialized === undefined) return null;

  // Three UTF-8 bytes per token allows for dense JSON and weighs multibyte
  // text. The archived Jev samples needed up to 210 extra input tokens at
  // that ratio, so allow 256 for provider framing.
  const input = Math.ceil(Buffer.byteLength(serialized) / 3) + 256;
  if (price.output === 0) return input * price.input;

  for (const limit of [request.max_completion_tokens, request.max_tokens]) {
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0)
      return input * price.input + limit * price.output;
  }
  // The uncapped editor returns replacement text and optional summaries from
  // its evidence. Allow up to the input size in tokens for that JSON, plus
  // 8,192 for reasoning (the editor truncation fixture includes 8,000).
  return input * price.input + (input + 8192) * price.output;
}

export function actualCost(raw: unknown, model: string): number | null {
  const response = object(raw);
  const gateway = object(object(response.providerMetadata).gateway);
  const usage = object(response.usage);
  const cost = gateway.cost ?? usage.cost;
  if (
    (typeof cost === "number" ||
      (typeof cost === "string" && cost.trim() !== "")) &&
    Number.isFinite(Number(cost)) &&
    Number(cost) >= 0
  )
    return Math.ceil(Number(cost) * 1e9);
  const price = nanoPerToken.get(model);
  if (!price) return null;
  const input = usage.inputTokens ?? usage.prompt_tokens;
  const output = usage.outputTokens ?? usage.completion_tokens;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0)
    return null;
  if (price.output === 0) return Math.ceil(input * price.input);
  if (typeof output !== "number" || !Number.isFinite(output) || output < 0)
    return null;
  return Math.ceil(input * price.input + output * price.output);
}

/** Start a physical attempt while recorded UTC-day spend is below the target.
 * The target is one dollar for each allowlisted account that exists, shared by
 * every owner; the purpose's soft cap, sized by how many of those accounts have
 * the task manager on, applies inside it.
 * Known-model attempts reserve their estimated cost in actual_nano until it
 * can be replaced with actual cost or cleared. Unknown estimates stay NULL.
 * The check uses already recorded spend, so the newly admitted call may overshoot.
 */
export async function startSpend(
  ownerId: string,
  runId: string,
  model: string,
  purpose: Exclude<SpendPurpose, "task_links"> = "pages",
  reservation: number | null = null,
): Promise<string> {
  if (!(["pages", "task_keeper"] as readonly string[]).includes(purpose))
    throw new Error("Unknown spending purpose");
  const [accounts, taskAccounts] = await Promise.all([
    presentAccountCount(),
    tasksEnabledAccountCount(),
  ]);
  const result = await getPool().query<{ id: string }>(
    `INSERT INTO brain_consolidation_spend(owner_id,run_id,model,day,purpose,actual_nano)
     SELECT $1,$2,$3,(now() AT TIME ZONE 'UTC')::date,$4,$8
     WHERE (SELECT COALESCE(sum(actual_nano),0) FROM brain_consolidation_spend
            WHERE day=(now() AT TIME ZONE 'UTC')::date) < $5
       AND (SELECT COALESCE(sum(actual_nano),0) FROM brain_consolidation_spend
            WHERE day=(now() AT TIME ZONE 'UTC')::date
              AND purpose=ANY($6::text[])) < $7
     RETURNING id`,
    [
      ownerId,
      runId,
      model,
      purpose,
      dailyBudgetNano(accounts),
      spendPurposeGroup(purpose),
      purposeBudgetNano(purpose, accounts, taskAccounts),
      reservation,
    ],
  );
  if (!result.rows.length) throw new BudgetExhaustedError(purpose);
  return result.rows[0].id;
}

/** Recorded costs and outstanding reservations for one run and these purposes. */
export async function recordedSpendNano(
  ownerId: string,
  runId: string,
  purposes: readonly SpendPurpose[],
): Promise<number> {
  const { rows } = await getPool().query<{ total: string }>(
    `SELECT COALESCE(sum(actual_nano),0)::text AS total FROM brain_consolidation_spend
     WHERE owner_id=$1 AND run_id=$2 AND purpose=ANY($3::text[])`,
    [ownerId, runId, purposes],
  );
  return Number(rows[0]?.total ?? 0);
}

async function updateSpendBestEffort(
  id: string,
  cost: number | null,
  operation: "reconcile" | "release",
) {
  try {
    await getPool().query(
      "UPDATE brain_consolidation_spend SET actual_nano=$2 WHERE id=$1",
      [id, cost],
    );
  } catch (error) {
    // Keep the reservation and let the caller use the paid response or the
    // original provider error. Log only the safe SQL diagnostic and row ID.
    console.error("consolidation.spend_update_error", {
      id,
      operation,
      ...failureDiagnostic(error),
    });
  }
}

export function budgetedGateway(
  ownerId: string,
  runId: string,
  purpose: Exclude<SpendPurpose, "task_links"> = "pages",
): GatewayCall {
  return async <T>(
    path: Parameters<GatewayCall>[0],
    body: unknown,
  ): Promise<T> => {
    const model = String(object(body).model);
    const id = await startSpend(
      ownerId,
      runId,
      model,
      purpose,
      estimateSpendNano(body),
    );
    let response: T;
    try {
      response = await gatewayRequest<T>(path, body);
    } catch (error) {
      await updateSpendBestEffort(id, null, "release");
      throw error;
    }
    await updateSpendBestEffort(id, actualCost(response, model), "reconcile");
    return response;
  };
}
