import type { ManageAutomationsArgs } from '@lobu/core/contracts/tools/manage-automations';
import { ToolUserError } from '../../../utils/errors';

/**
 * The fields each edit action applies. The input schema is one flat object, so it
 * accepts every field for every action; this list is what makes an action refuse
 * the ones it would drop. `handleUpdate` and `handleCreateVersion` take
 * {@link AutomationEditArgs}, so a handler cannot read a field missing here, and
 * the ClientSDK inputs derive from the same lists.
 */
export const AUTOMATION_EDIT_FIELDS = {
  // schedule/timezone are projections of triggers (resolveAutomationTriggerWrite);
  // patch them only via triggers, not as direct writable fields.
  update: [
    'execution_config',
    'triggers',
    'managed_agent_id',
    'tags',
    'device_worker_id',
    'agent_kind',
    'delivery_target',
    'min_cooldown_seconds',
  ],
  create_version: [
    'name',
    'description',
    'prompt',
    'skills',
    'sources',
    'outputs',
    'reactions_guidance',
    'triggers',
    'change_notes',
    'set_as_current',
  ],
} as const satisfies Record<string, ReadonlyArray<keyof ManageAutomationsArgs>>;

type AutomationEditAction = keyof typeof AUTOMATION_EDIT_FIELDS;

export type AutomationEditField<Action extends AutomationEditAction> =
  (typeof AUTOMATION_EDIT_FIELDS)[Action][number];

/** What an edit handler may read. */
export type AutomationEditArgs<Action extends AutomationEditAction> = Pick<
  ManageAutomationsArgs,
  'action' | 'automation_id' | AutomationEditField<Action>
>;

/**
 * `create_version` fields written to the Automation itself, never to the version
 * row. A draft (`set_as_current: false`) leaves the Automation alone and nothing
 * activates it later, so it has nowhere to keep them.
 */
const CURRENT_VERSION_FIELDS: readonly string[] = [
  'sources',
  'triggers',
] satisfies AutomationEditField<'create_version'>[];

/** Where a refused field belongs when it is not a field of the other edit action. */
const OTHER_FIELD_HOMES: Partial<Record<keyof ManageAutomationsArgs, string>> = {
  reaction_script: "use action: 'set_reaction_script'",
  status: "an Automation is retired via action: 'delete' (→ archived)",
  entity_id: "entity targeting is set at 'create' / 'create_from_version'",
  entity_ids: "entity targeting is set at 'create' / 'create_from_version'",
};

/**
 * Refuse an `update` or `create_version` carrying a field it would drop. Runs on
 * the request, before any access check or write-gate, so the human-immediate and
 * the agent-approval paths refuse identically and an approval card never lists a
 * change that approving would not apply. Proposals queued before this check do not
 * pass through here and stay approvable.
 */
export function assertAutomationEditFields(args: ManageAutomationsArgs): void {
  const { action } = args;
  if (action !== 'update' && action !== 'create_version') return;
  if (action === 'update' && args.automation_id == null) {
    throw new ToolUserError('automation_id is required for update action');
  }
  const applied: readonly string[] = AUTOMATION_EDIT_FIELDS[action];
  const passed = Object.entries(args).flatMap(([field, value]) =>
    value === undefined || field === 'action' || field === 'automation_id' ? [] : [field]
  );
  const refused = passed.filter((field) => !applied.includes(field));
  if (refused.length > 0) {
    const other = action === 'update' ? 'create_version' : 'update';
    const otherFields: readonly string[] = AUTOMATION_EDIT_FIELDS[other];
    const explained = refused.map((field) => {
      const home = otherFields.includes(field)
        ? `use action: '${other}'`
        : OTHER_FIELD_HOMES[field as keyof ManageAutomationsArgs];
      return home ? `'${field}' (${home})` : `'${field}'`;
    });
    throw new ToolUserError(
      `${action} does not apply ${explained.join(', ')}, so nothing was changed. ${action} applies only: ${applied.join(', ')}.`
    );
  }
  if (action === 'create_version' && args.set_as_current === false) {
    const dropped = passed.filter((field) => CURRENT_VERSION_FIELDS.includes(field));
    if (dropped.length > 0) {
      throw new ToolUserError(
        `create_version with set_as_current: false does not apply ${dropped.map((field) => `'${field}'`).join(', ')}, so nothing was changed. ${CURRENT_VERSION_FIELDS.join(' and ')} apply only when the version becomes current: omit them, or publish with set_as_current: true.`
      );
    }
  }
  if (action === 'update' && passed.length === 0) {
    throw new ToolUserError(
      `update changes runtime config only and needs at least one such field: ${applied.join(', ')}. Versioned fields (prompt, skills, sources, …) use action: 'create_version'; an Automation is retired via action: 'delete'.`
    );
  }
}
