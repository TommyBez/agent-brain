import { fingerprint } from "../../canonical-json";
import { JEV_MODEL } from "./jev";
import { recordKeys } from "./keys";
import type { Evaluation, Judgment } from "./types";

/** A cached evaluation must carry every field used to save a judgment. */
export const compactEvaluationFields = [
  "answers",
  "model",
  "promptVersion",
  "inputTokens",
  "outputTokens",
] as const satisfies readonly (keyof Evaluation)[];

type CompactEvaluation = Pick<
  Evaluation,
  (typeof compactEvaluationFields)[number]
>;
export type CompactJudgment = CompactEvaluation & {
  evaluationKey: ReturnType<typeof recordKeys.evaluation>;
};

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
        ? entry.map((judgment: Judgment | CompactJudgment) => {
            const evaluation = Object.fromEntries(
              compactEvaluationFields.map((field) => [field, judgment[field]]),
            ) as CompactEvaluation;
            return {
              evaluationKey:
                "evaluationKey" in judgment
                  ? judgment.evaluationKey
                  : recordKeys.evaluation(
                      fingerprint({
                        model: JEV_MODEL,
                        request: {
                          state: judgment.state,
                          questions: judgment.questions,
                        },
                      }),
                    ),
              ...evaluation,
            } satisfies CompactJudgment;
          })
        : compactRecord(entry),
    ]),
  );
}
