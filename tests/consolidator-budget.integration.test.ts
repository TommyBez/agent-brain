import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { getPool } from "../lib/db";
import {
  actualCost,
  BudgetExhaustedError,
  budgetedGateway,
  EDITOR_MODEL,
  estimateSpendNano,
  recordedSpendNano,
  startSpend,
} from "../lib/maintenance/consolidator/budget";
import { JEV_MODEL } from "../lib/maintenance/consolidator/jev";
import { GatewayRequestError } from "../lib/maintenance/gateway";
import { hygieneRequest } from "../lib/maintenance/task-keeper/hygiene";
import { TASK_KEEPER_LIMITS } from "../lib/maintenance/task-keeper/policy";
import { page } from "./helpers/consolidator";

const database = process.env.BRAIN_TEST_DATABASE_URL;
test(
  "recorded spend gates new calls across owners and runs, allows overshoot and ignores unknown costs",
  { skip: !database },
  async (t) => {
    assert.ok(database);
    const schema = `budget_${randomUUID().replaceAll("-", "")}`;
    const { Pool } = await import("pg");
    const setup = new Pool({ connectionString: database });
    await setup.query(`CREATE SCHEMA ${schema}`);
    await setup.query(
      `CREATE TABLE ${schema}.brain_consolidation_spend (LIKE public.brain_consolidation_spend INCLUDING ALL)`,
    );
    await setup.query(
      `CREATE TABLE ${schema}."user" (id text PRIMARY KEY, email text NOT NULL)`,
    );
    // No account has the task manager on: pages keep the whole pooled cap.
    // spend-purpose covers the soft caps of accounts that turn it on.
    await setup.query(
      `CREATE TABLE ${schema}.brain_task_settings (LIKE public.brain_task_settings INCLUDING ALL)`,
    );
    const isolated = new URL(database);
    isolated.searchParams.set("options", `-c search_path=${schema},public`);
    process.env.DATABASE_URL = isolated.toString();
    const owner = `budget-test-${randomUUID()}`;
    const other = `${owner}-other`;
    const email = `${owner}@example.invalid`;
    const secondEmail = `${other}@example.invalid`;
    const pool = getPool();
    const previousKey = process.env.AI_GATEWAY_API_KEY;
    const previousOwner = process.env.BRAIN_OWNER_EMAIL;
    process.env.AI_GATEWAY_API_KEY = "test-only";
    process.env.BRAIN_OWNER_EMAIL = email;
    await pool.query(`INSERT INTO "user" (id, email) VALUES ($1, $2)`, [
      owner,
      email,
    ]);
    t.after(async () => {
      await pool.query(
        "DELETE FROM brain_consolidation_spend WHERE owner_id=ANY($1::text[])",
        [[owner, other]],
      );
      if (previousKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
      else process.env.AI_GATEWAY_API_KEY = previousKey;
      if (previousOwner === undefined) delete process.env.BRAIN_OWNER_EMAIL;
      else process.env.BRAIN_OWNER_EMAIL = previousOwner;
      await pool.end();
      await setup.query(`DROP SCHEMA ${schema} CASCADE`);
      await setup.end();
    });
    const priorId = await startSpend(other, "prior-run", "typesafe-ai/jev");
    await pool.query(
      "UPDATE brain_consolidation_spend SET actual_nano=999999999 WHERE id=$1",
      [priorId],
    );
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      Response.json({ providerMetadata: { gateway: { cost: "0.05" } } }),
    );
    const response = await budgetedGateway(owner, "overshoot-run")("evaluate", {
      model: "typesafe-ai/jev",
      state: "A fact",
      questions: {},
    });
    assert.ok(response);
    await assert.rejects(
      budgetedGateway(other, "blocked-run")("evaluate", {
        model: "typesafe-ai/jev",
        state: "A fact",
        questions: {},
      }),
      BudgetExhaustedError,
    );
    assert.equal(fetch.mock.callCount(), 1);
    const total = await pool.query(
      "SELECT sum(actual_nano)::text AS total FROM brain_consolidation_spend",
    );
    assert.equal(total.rows[0].total, "1049999999");
    await pool.query("DELETE FROM brain_consolidation_spend");

    process.env.BRAIN_OWNER_EMAIL = `${email},${secondEmail}`;
    await pool.query(`INSERT INTO "user" (id, email) VALUES ($1, $2)`, [
      other,
      secondEmail,
    ]);
    const withinCeiling = await startSpend(
      other,
      "two-account-room",
      "typesafe-ai/jev",
    );
    await pool.query(
      "UPDATE brain_consolidation_spend SET actual_nano=2000000000 WHERE id=$1",
      [withinCeiling],
    );
    await assert.rejects(
      startSpend(owner, "two-account-blocked", "typesafe-ai/jev"),
      BudgetExhaustedError,
    );
    await pool.query(
      "UPDATE brain_consolidation_spend SET actual_nano=1500000000 WHERE id=$1",
      [withinCeiling],
    );
    assert.ok(
      await startSpend(owner, "two-account-allowed", "typesafe-ai/jev"),
    );
    await pool.query("DELETE FROM brain_consolidation_spend");
    process.env.BRAIN_OWNER_EMAIL = email;

    fetch.mock.mockImplementation(async () => {
      throw new Error("Unknown provider outcome");
    });
    const send = budgetedGateway(owner, "retry-run");
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        send("evaluate", {
          model: "typesafe-ai/jev",
          state: "A fact",
          questions: {},
        }),
      );
    const unknown = await pool.query(
      "SELECT actual_nano FROM brain_consolidation_spend WHERE owner_id=$1",
      [owner],
    );
    assert.equal(unknown.rowCount, 2);
    assert.ok(unknown.rows.every((row) => row.actual_nano === null));

    fetch.mock.mockImplementation(async () =>
      Response.json({ providerMetadata: { gateway: { cost: "0.000042" } } }),
    );
    await send("evaluate", {
      model: "typesafe-ai/jev",
      state: "Another fact",
      questions: {},
    });
    const actual = await pool.query(
      "SELECT actual_nano FROM brain_consolidation_spend WHERE owner_id=$1 AND actual_nano IS NOT NULL",
      [owner],
    );
    assert.equal(actual.rows[0].actual_nano, "42000");

    await pool.query(`
      CREATE FUNCTION fail_spend_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'synthetic disk full' USING ERRCODE = '53100';
      END;
      $$;
      CREATE TRIGGER fail_spend_update BEFORE UPDATE ON brain_consolidation_spend
        FOR EACH ROW WHEN (NEW.run_id IN ('failed-reconcile', 'failed-release'))
        EXECUTE FUNCTION fail_spend_write();
      CREATE TRIGGER fail_spend_insert BEFORE INSERT ON brain_consolidation_spend
        FOR EACH ROW WHEN (NEW.run_id = 'failed-insert')
        EXECUTE FUNCTION fail_spend_write();
    `);
    const taskPages = ["Kickoff", "Pilot", "Feedback", "Handover"].map(
      (title) =>
        page(
          title,
          `## ${title}\n${"The project team reviewed the report and confirmed the remaining tasks.\n".repeat(90)}`,
        ),
    );
    const { state, questions } = hygieneRequest(
      {
        id: "task-1",
        number: 1,
        title: "Send the project report",
        description: "Summarize the pilot, feedback, and handover.",
        acceptanceCriteria: ["Report sent to stakeholders"],
        projectPageId: null,
        pageIds: taskPages.map(({ id }) => id),
      },
      taskPages,
    );
    const keeperBody = { model: JEV_MODEL, state, questions };
    // Representative hygiene usage from the task manager budget sizing.
    const jevResponse = { usage: { inputTokens: 7000 } };
    const jevCost = 294_000;
    const editorBody = {
      model: EDITOR_MODEL,
      messages: [
        { role: "system", content: "Return the strict JSON patch schema." },
        { role: "user", content: taskPages[0].markdown },
      ],
    };
    const editorResponse = {
      usage: { prompt_tokens: 1200, completion_tokens: 2000 },
    };
    const editorCost = 1_380_000;

    await t.test(
      "SQLSTATE 53100 keeps the paid response and gates the next call",
      async (t) => {
        const log = t.mock.method(console, "error", () => {});
        for (const [purpose, cap] of [
          ["pages", 1_000_000_000],
          ["task_keeper", 100_000_000],
        ] as const) {
          await pool.query("DELETE FROM brain_consolidation_spend");
          if (purpose === "task_keeper")
            await pool.query(
              "INSERT INTO brain_task_settings (owner_id, enabled) VALUES ($1, true)",
              [owner],
            );
          await startSpend(other, "prior", JEV_MODEL, purpose, cap - jevCost);
          const runId = "failed-reconcile";
          const send = budgetedGateway(owner, runId, purpose);
          const fetchCalls = fetch.mock.callCount();
          fetch.mock.mockImplementation(async () => {
            assert.equal(
              await recordedSpendNano(owner, runId, [purpose]),
              estimateSpendNano(keeperBody),
            );
            return Response.json(jevResponse);
          });
          assert.deepEqual(await send("evaluate", keeperBody), jevResponse);
          const retained = await recordedSpendNano(owner, runId, [purpose]);
          assert.equal(retained, estimateSpendNano(keeperBody));
          assert.ok(
            retained >= (actualCost(jevResponse, JEV_MODEL) ?? Infinity),
          );
          await assert.rejects(
            send("evaluate", keeperBody),
            BudgetExhaustedError,
          );
          assert.equal(fetch.mock.callCount(), fetchCalls + 1);
        }
        assert.deepEqual(
          log.mock.calls.map(({ arguments: [, diagnostic] }) => [
            diagnostic.operation,
            diagnostic.code,
          ]),
          [
            ["reconcile", "53100"],
            ["reconcile", "53100"],
          ],
        );
      },
    );

    await t.test(
      "a full hygiene pass and page edit settle to exact cost at the caps",
      async () => {
        await pool.query("DELETE FROM brain_consolidation_spend");
        const count = TASK_KEEPER_LIMITS.hygieneTasksPerRun;
        await startSpend(
          other,
          "prior-tasks",
          JEV_MODEL,
          "task_keeper",
          100_000_000 - count * jevCost,
        );
        await startSpend(
          other,
          "prior-pages",
          EDITOR_MODEL,
          "pages",
          900_000_000 - editorCost,
        );
        const send = budgetedGateway(owner, "night", "task_keeper");
        fetch.mock.mockImplementation(async () => Response.json(jevResponse));
        for (let i = 0; i < count; i++) await send("evaluate", keeperBody);
        assert.equal(
          await recordedSpendNano(owner, "night", ["task_keeper"]),
          count * jevCost,
        );
        const sendPage = budgetedGateway(owner, "night");
        fetch.mock.mockImplementation(async () =>
          Response.json(editorResponse),
        );
        await sendPage("chat/completions", editorBody);
        assert.equal(
          await recordedSpendNano(owner, "night", ["pages"]),
          editorCost,
        );
        const fetchCalls = fetch.mock.callCount();
        await assert.rejects(
          send("evaluate", keeperBody),
          BudgetExhaustedError,
        );
        await assert.rejects(
          sendPage("chat/completions", editorBody),
          BudgetExhaustedError,
        );
        assert.equal(fetch.mock.callCount(), fetchCalls);
      },
    );

    await t.test(
      "an unknown response cost clears a known-model reservation",
      async () => {
        await pool.query("DELETE FROM brain_consolidation_spend");
        fetch.mock.mockImplementation(async () => Response.json({}));
        const send = budgetedGateway(owner, "unknown-cost");
        await send("evaluate", keeperBody);
        const { rows } = await pool.query(
          "SELECT actual_nano FROM brain_consolidation_spend",
        );
        assert.deepEqual(rows, [{ actual_nano: null }]);
      },
    );

    await t.test(
      "provider error identity survives release success and failure",
      async (t) => {
        const log = t.mock.method(console, "error", () => {});
        const providerError = new GatewayRequestError("Provider failure", {
          retryable: true,
          status: 503,
        });
        fetch.mock.mockImplementation(async () =>
          // Fail inside gatewayRequest after its transport catch so its caller
          // receives this exact error object.
          Object.defineProperty(new Response(), "ok", {
            get() {
              throw providerError;
            },
          }),
        );
        for (const runId of ["released", "failed-release"]) {
          await assert.rejects(
            budgetedGateway(owner, runId)("evaluate", keeperBody),
            (error: unknown) => error === providerError,
          );
          const { rows } = await pool.query(
            "SELECT actual_nano::float8 AS actual_nano FROM brain_consolidation_spend WHERE run_id=$1",
            [runId],
          );
          assert.deepEqual(rows, [
            {
              actual_nano:
                runId === "released" ? null : estimateSpendNano(keeperBody),
            },
          ]);
        }
        assert.equal(log.mock.callCount(), 1);
        assert.equal(log.mock.calls[0].arguments[1].operation, "release");
        assert.equal(log.mock.calls[0].arguments[1].code, "53100");
      },
    );

    await t.test("an INSERT failure prevents a gateway call", async () => {
      const fetchCalls = fetch.mock.callCount();
      await assert.rejects(
        budgetedGateway(owner, "failed-insert")("evaluate", keeperBody),
        { code: "53100" },
      );
      assert.equal(fetch.mock.callCount(), fetchCalls);
    });
  },
);
