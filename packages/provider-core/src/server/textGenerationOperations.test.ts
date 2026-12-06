import { assert, it } from "@effect/vitest";
import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { decodeJsonReply } from "./textGenerationOperations.ts";
import { ApprovalReviewOutput } from "./approvalReview.ts";

it.effect("requires one complete JSON object for approval reviews", () =>
  Effect.gen(function* () {
    const valid = '{"decision":"approve","reason":"Authorized tests"}';
    for (const text of [
      `Here is the answer: ${valid}`,
      `${valid}${valid}`,
      `\x60\x60\x60json\n${valid}\n\x60\x60\x60`,
      `${valid} trailing`,
    ]) {
      const error = yield* Effect.flip(
        decodeJsonReply(
          { operation: "reviewApproval", outputSchema: ApprovalReviewOutput },
          "reviewer",
          text,
        ),
      );
      assert.instanceOf(error, TextGenerationError);
    }
    assert.deepEqual(
      yield* decodeJsonReply(
        { operation: "reviewApproval", outputSchema: ApprovalReviewOutput },
        "reviewer",
        ` \n${valid}\n `,
      ),
      { decision: "approve", reason: "Authorized tests" },
    );
  }),
);
