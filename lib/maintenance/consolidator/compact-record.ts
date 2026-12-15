import { fingerprint } from "../../canonical-json";
import { JEV_MODEL } from "./jev";
import { recordKeys } from "./keys";
import type { Evaluation, EvaluationRequest, Judgment } from "./types";

export function evaluationCacheKey(request: EvaluationRequest) {
  return recordKeys.evaluation(fingerprint({ model: JEV_MODEL, request }));
}

/** A cached evaluation must carry every field used to save a judgment. */
export const compactEvaluationFields = [
  "answers",
  "model",
  "promptVersion",
  "inputTokens",
  "outputTokens",
] as const satisfies readonly Exclude<keyof Evaluation, "providerMetadata">[];

type EvaluationFields = Pick<
  Evaluation,
  (typeof compactEvaluationFields)[number]
>;
export type PersistedEvaluation = EvaluationFields & {
  providerMetadata?: never;
};
export type CompactJudgment = PersistedEvaluation & {
  evaluationKey: ReturnType<typeof recordKeys.evaluation>;
  state?: never;
  questions?: never;
};

export function compactEvaluation(
  evaluation: EvaluationFields,
): PersistedEvaluation {
  const { answers, model, promptVersion, inputTokens, outputTokens } =
    evaluation;
  return { answers, model, promptVersion, inputTokens, outputTokens };
}

/** Drop repeated page text/prompts, including verification nested in decisions.
 * Keep exact request identity and typed answers (including all probabilities).
 */
export function compactRecord(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactRecord);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      key === "judgments" && Array.isArray(entry)
        ? entry.map(
            (judgment: Judgment | CompactJudgment): CompactJudgment => ({
              evaluationKey:
                "evaluationKey" in judgment
                  ? judgment.evaluationKey
                  : evaluationCacheKey({
                      state: judgment.state,
                      questions: judgment.questions,
                    }),
              ...compactEvaluation(judgment),
            }),
          )
        : compactRecord(entry),
    ]),
  );
}
