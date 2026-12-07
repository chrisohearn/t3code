import { missingWorkspaceMessage } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { isTemporaryPath } from "../project/temporaryFolder.ts";

export class ProviderInstanceNotFoundError extends Schema.TaggedError<ProviderInstanceNotFoundError>()(
  "ProviderInstanceNotFoundError",
  {
    instanceId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No provider instance bound to id '${this.instanceId}'`;
  }
}

export { ProviderDriverError } from "@t3tools/provider-core/server/errors";

export class ProviderWorkspaceMissingError extends Schema.TaggedError<ProviderWorkspaceMissingError>()(
  "ProviderWorkspaceMissingError",
  {
    threadId: Schema.String,
    cwd: Schema.String,
  },
) {
  override get message(): string {
    const temporary = isTemporaryPath(this.cwd)
      ? "It is under a temporary folder, which the system clears at reboot. "
      : "";
    return `${missingWorkspaceMessage(this.cwd)}. ${temporary}Restore the folder at this path before retrying.`;
  }
}
