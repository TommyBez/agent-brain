import assert from "node:assert/strict";
import test from "node:test";
import {
  actualCost,
  DAILY_BUDGET_NANO,
  dailyBudgetNano,
  EDITOR_MODEL,
  estimateSpendNano,
} from "../lib/maintenance/consolidator/budget";

test("daily spending target is one dollar for each present account", () => {
  assert.equal(DAILY_BUDGET_NANO, 1e9);
  assert.equal(dailyBudgetNano(1), 1e9);
  assert.equal(dailyBudgetNano(3), 3e9);
  assert.equal(dailyBudgetNano(0), 0);
});

test("actual spend prefers Gateway cost and includes both editor input and output", () => {
  assert.equal(
    actualCost(
      { providerMetadata: { gateway: { cost: "0.002" } } },
      "typesafe-ai/jev",
    ),
    2_000_000,
  );
  assert.equal(
    actualCost({ usage: { inputTokens: 1000 } }, "typesafe-ai/jev"),
    42000,
  );
  assert.equal(
    actualCost({ usage: { inputTokens: 1000 } }, "typesafe-ai/jev-1.14.0"),
    42000,
  );
  assert.equal(
    actualCost(
      { usage: { prompt_tokens: 1000, completion_tokens: 2000 } },
      EDITOR_MODEL,
    ),
    1_350_000,
  );
  assert.equal(actualCost({}, EDITOR_MODEL), null);
  assert.equal(
    actualCost(
      { usage: { prompt_tokens: -1, completion_tokens: 0 } },
      EDITOR_MODEL,
    ),
    null,
  );
});

test("an empty provider cost is unknown rather than a free call", () => {
  assert.equal(actualCost({ usage: { cost: "" } }, EDITOR_MODEL), null);
});

test("Jev reserves input only for both model IDs, including UTF-8 evidence", () => {
  for (const model of ["typesafe-ai/jev", "typesafe-ai/jev-1.14.0"]) {
    const body = {
      model,
      state: "Esito: attività completata. 検証済み。",
      questions: { complete: { type: "boolean" } },
      max_tokens: 8192,
    };
    const inputTokens =
      Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 3) + 256;
    const reserve = estimateSpendNano(body);
    assert.equal(reserve, inputTokens * 42);
    assert.equal(
      reserve,
      actualCost({ usage: { inputTokens, outputTokens: 8192 } }, model),
    );
  }
});

test("editor reserves the request output limit or a margin for patches and reasoning", () => {
  const body = {
    model: EDITOR_MODEL,
    messages: [
      { role: "system", content: "Return only the JSON patches." },
      {
        role: "user",
        content: "## Project status\nPilot complete. ".repeat(120),
      },
    ],
  };
  for (const [request, limit] of [
    [body, null],
    [{ ...body, max_tokens: 512 }, 512],
    [{ ...body, max_tokens: 512, max_completion_tokens: 1024 }, 1024],
  ] as const) {
    const input =
      Math.ceil(Buffer.byteLength(JSON.stringify(request)) / 3) + 256;
    const output = limit ?? input + 8192;
    const reserve = estimateSpendNano(request);
    assert.equal(reserve, input * 150 + output * 600);
    assert.equal(
      reserve,
      actualCost(
        { usage: { prompt_tokens: input, completion_tokens: output } },
        EDITOR_MODEL,
      ),
    );
  }
});

test("unpriced models reserve NULL and can still use reported Gateway cost", () => {
  for (const model of ["unpriced/model", "constructor"]) {
    assert.equal(estimateSpendNano({ model, max_tokens: 1000 }), null);
    assert.equal(actualCost({ usage: { inputTokens: 1000 } }, model), null);
    assert.equal(actualCost({ usage: { cost: "0.001" } }, model), 1_000_000);
  }
});
