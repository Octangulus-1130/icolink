/**
 * 服务端错误码的英文文案（UI-01 / 全语言）。
 *
 * 服务端返回 `{ error, code }`：`error` 仍是当前最具体的中文说明，`code` 是
 * 稳定标识。中文界面直接用 `error`（最具体）；英文界面优先按 `code` 说一句
 * 可读的话，没有登记过的 code 退化成「把下划线换成空格」的可读标识，绝不把
 * 中文原文丢给英文用户。
 *
 * 这里只放英文：其它语言的文案仍走 i18n.js 的既有词表与回退。
 */

import { getLocale, t } from './i18n.js';

const EN = {
  unauthorized: 'The service token is missing or invalid.',
  http: 'The request failed.',
  not_found: 'Not found.',
  method_not_allowed: 'This action is not allowed.',
  bad_json: 'The request body is not valid JSON.',
  bad_body: 'The request body is invalid.',
  bad_host: 'The request origin is not allowed.',
  bad_origin: 'The request origin is not allowed.',
  body_too_large: 'The request body is too large.',
  rate_limited: 'Too many requests; try again shortly.',
  internal: 'The local service hit an internal error.',
  score_days_invalid: 'days must be an integer between 0 and 3650.',
  score_range_invalid: 'from/to must be valid dates.',
  score_bucket_invalid: 'Invalid bucket key.',
  score_role_invalid: 'Invalid role.',
  score_mode_invalid: 'Invalid mode.',
  score_harness_invalid: 'Invalid harness id.',
  score_include_trials_invalid: 'includeTrials must be 0 or 1.',
  score_source_invalid: 'source must be auto, derived, or aggregate.',
  score_aggregate_project_unsupported:
    'The aggregate ledger is global and cannot be filtered by project; use source=derived or auto.',

  run_missing: 'This run no longer exists.',
  thread_missing: 'This conversation no longer exists.',
  turn_invalid: 'Turn must be an integer between 1 and 9999.',
  after_seq_invalid: 'afterSeq must be a non-negative integer.',
  scope_denied: 'This draft is outside the allowed client scope.',
  turn_missing: 'That turn does not exist in this conversation.',
  project_scope_denied: 'This item does not belong to the selected project.',
  graph_view_failed: 'The graph view for this run could not be built.',
  run_active: 'This run is still active.',
  run_finished: 'This run has already finished.',
  run_not_terminal: 'The run has not finished yet.',
  run_running: 'The run is still running.',
  run_without_graph: 'This run has no task graph.',
  run_owned_elsewhere: 'Another window owns this run.',
  cancel_channel_unavailable:
    'Another icolink process owns this run and its local cancel channel is unavailable; stop it from that window.',
  run_id_invalid: 'Invalid run id.',
  nothing_to_rerun: 'This run has no failed or unfinished steps to rerun.',
  step_rerun_in_progress: 'This run is already rerunning unfinished steps.',
  step_rerun_unsupported: 'In-place step rerun is not supported for this run.',
  step_rerun_unavailable:
    'Could not create a safe local lock for rerunning unfinished steps; check the data directory and try again.',
  target_harness_missing: 'One or more target harnesses are unavailable.',
  full_access_disabled: 'Full access is disabled in settings; enable it before granting it to a single run.',
  full_access_unacknowledged: 'Full access requires explicit acknowledgement for every run.',
  full_access_not_requested: 'This plan did not request full access; tick it in the composer and send again.',
  planner_key_invalid: 'Invalid API key format.',
  planner_key_required: 'The API URL changed; re-enter the API key before continuing.',
  planner_cancelled: 'Planning was cancelled.',
  simple_cwd_invalid: 'The isolated read-only folder for a simple task is unavailable.',
  simple_full_access_forbidden: 'Simple read-only runs cannot use full access.',
  simple_isolation_failed: 'Could not create a safe read-only environment for the simple task.',
  thread_active: 'This topic is still running; wait for this turn to finish first.',
  thread_busy: 'This topic is preparing its next turn; try again in a moment.',
  task_missing: 'This task does not exist.',
  task_not_failed: 'Only failed tasks can be retried.',
  step_missing: 'This step does not exist.',
  budget_not_paused: 'The run is not waiting for a budget decision.',
  budget_action_invalid: 'Unknown budget action.',
  recovery_in_progress: 'Recovery is already in progress.',
  rerun_in_progress: 'A rerun is already in progress.',
  resume_impossible: 'This run cannot be resumed.',
  checkpoint_missing: 'No checkpoint is available for this run.',

  cwd_required: 'Choose a working directory first.',
  cwd_missing: 'The working directory does not exist.',
  cwd_not_dir: 'The working directory is not a directory.',
  cwd_forbidden: 'The working directory is outside the allowed roots.',
  cwd_unresolvable: 'The working directory cannot be resolved.',
  root_too_broad: 'The allowed root is too broad.',
  roots_empty: 'No allowed roots are configured.',
  parent_cwd_missing: 'The parent workspace no longer exists.',
  parent_cwd_unavailable: 'The parent workspace is unavailable.',
  sandbox_unavailable: 'Sandbox isolation is required but unavailable on this machine.',
  resource_limits_unavailable: 'Resource limits cannot be enforced on this machine.',

  harness_missing: 'The selected harness is not installed.',
  harness_unknown: 'Unknown harness.',
  no_harness: 'Select at least one harness.',
  invalid_harness: 'Invalid harness selection.',
  not_detected: 'This harness is not detected on this machine.',
  no_login: 'This harness has no login flow.',
  no_terminal: 'A terminal is needed to log in, but none was found.',
  model_not_supported: 'This model is not available.',
  base_url_unsupported: 'This base URL is not supported.',
  install_dir_invalid:
    'The installation directory must be an absolute path without quotes, % or line breaks.',
  install_dir_missing: 'That installation directory does not exist, or is not a directory.',

  workflow_missing: 'This workflow no longer exists.',
  workflow_invalid: 'The workflow is invalid.',
  workflow_param_invalid: 'A workflow parameter is invalid.',
  workflow_harness_required: 'A harness is required for this workflow.',
  workflow_subflow_invalid: 'The referenced subflow is invalid.',
  design_required: 'A workflow design is required.',
  graph_empty: 'The task graph is empty.',
  dependency_invalid: 'Task dependencies are invalid.',
  dependency_missing: 'A dependency does not exist.',
  dependency_cancelled: 'A dependency was cancelled.',
  dependency_timeout: 'A dependency timed out.',
  dependency_too_many: 'Too many dependencies.',

  trigger_missing: 'This trigger no longer exists.',
  trigger_blocked: 'This trigger cannot run right now.',
  trigger_no_run: 'This trigger has no run to cancel.',
  trigger_secret_invalid: 'The webhook secret is invalid.',
  invalid_secret: 'The secret is invalid.',

  project_missing: 'This project no longer exists.',
  project_archived: 'This project is archived.',
  project_id_invalid: 'Invalid project id.',
  project_empty: 'The project has no files.',
  project_roots_empty: 'The project has no allowed roots.',

  share_missing: 'This share no longer exists.',
  share_path_missing: 'A shared path does not exist.',
  share_path_outside: 'A shared path is outside the project workspace.',
  share_path_empty: 'A shared path is empty.',
  share_paths_required: 'At least one shared path is required.',
  share_paths_too_many: 'Too many shared paths.',
  share_same_project: 'A project cannot share with itself.',
  share_limit: 'The share limit has been reached.',
  share_busy: 'Another share operation is in progress.',
  share_lock_failed: 'Could not lock the share list.',
  share_unavailable: 'Sharing is unavailable.',
  share_not_granted: 'This share is not granted to the project.',
  share_source_unavailable: 'The source project workspace is unavailable.',
  share_source_roots_empty: 'The source project has no allowed roots.',
  share_imports_invalid: 'The imported shares are invalid.',
  share_imports_too_many: 'Too many imported shares.',

  browse_forbidden: 'This path is outside the project workspace.',
  browse_missing: 'This directory does not exist.',
  browse_not_dir: 'Only directories can be browsed.',
  browse_path_invalid: 'Browse paths must be relative.',
  browse_unreadable: 'This directory cannot be read.',

  mcp_client_missing: 'This MCP client no longer exists.',
  mcp_client_invalid: 'Invalid MCP client configuration.',
  mcp_client_limit: 'The MCP client limit has been reached.',
  mcp_client_reserved: 'This MCP client id is reserved.',

  upload_too_large: 'The file is too large.',
  upload_empty: 'The file is empty.',
  upload_busy: 'Another upload is in progress.',
  upload_bad_type: 'This file type is not allowed.',
  upload_aborted: 'The upload was aborted.',
  upload_target_invalid: 'The upload target is invalid.',
  upload_unsafe_path: 'The upload path is not allowed.',
  material_missing: 'This material no longer exists.',
  material_forbidden: 'This material is outside the allowed roots.',
  material_too_large: 'This material is too large.',
  artifact_not_found: 'This artifact no longer exists.',
  artifact_forbidden: 'This artifact is outside the allowed roots.',

  export_busy: 'An export is already running.',
  export_dir_invalid: 'The export directory is invalid.',
  export_dir_not_dir: 'The export target is not a directory.',
  export_dir_unwritable: 'The export directory is not writable.',
  export_dir_unreadable: 'The export directory cannot be read.',
  export_include_empty: 'Select at least one thing to export.',

  workspace_entry_missing: 'This workspace entry no longer exists.',
  workspace_kind_invalid: 'Invalid workspace entry type.',
  board_missing: 'The board does not exist.',
  knowledge_missing: 'The knowledge entry does not exist.',
  raw_not_saved: 'Raw output was not saved for this step (older records do not keep it).',
  raw_too_large: 'The saved raw output file is too large to read.',
  raw_kind_invalid: 'The raw output download kind is invalid.',
  knowledge_entry_missing: 'The knowledge entry does not exist.',
  knowledge_content_invalid: 'The knowledge entry content is invalid.',
  knowledge_action_invalid: 'Unknown knowledge action.',
  knowledge_disputed: 'This knowledge entry is disputed.',
  knowledge_already_resolved: 'This knowledge entry is already resolved or closed.',
  knowledge_terminal: 'This knowledge entry has been superseded and can no longer be changed.',
  knowledge_kind_invalid: 'Unknown handoff entry kind.',
  knowledge_status_invalid: 'Unknown handoff entry status.',
  knowledge_conflict_invalid: 'conflict must be none, open or resolved.',
  cross_project_unavailable: 'Cross-project access is unavailable.',
  cross_project_changed: 'The cross-project setup changed; reload and try again.',
  bridge_unavailable: 'The desktop bridge is unavailable.',
  bridge_unsupported: 'The desktop bridge does not support this action.',
  bridge_needs_base_url: 'The desktop bridge needs a base URL first.',
  update_busy: 'An update is already running.',
  update_check_failed: 'The update check failed.',
  update_failed: 'The update could not be completed.',
  update_unsupported: 'Updates are not supported in this build.',
  update_mac_manual:
    'On macOS, in-place updates inside iColink.app are disabled because they would break the code signature. Download the mac zip/dmg from the release, verify SHA256SUMS.txt, and replace iColink.app manually.',
  already_latest: 'Already up to date.',
  unsafe_login_cmd: 'The login command is not allowed.',
  decision_invalid: 'The decision must be accepted, modified, or rejected.',
  decision_run_not_finished:
    'Only a finished formal run (or a workflow run waiting at the decision gate) can record a user decision.',
  decision_trial_not_allowed: 'Trial runs do not support user decisions and are excluded from formal stats.',
  decision_gate_unavailable: 'This run is waiting for a decision, but the service cannot submit it.',
  decision_gate_closed: 'The decision gate has already closed; refresh the run state.',
  rework_run_not_finished: 'Finish the run before starting rework.',
  rework_exists: 'Rework has already been started for this run.',
  rework_not_modified: 'Only formal runs marked as modified (needs changes) can start rework.',
  rework_unavailable: 'This service cannot start rework from a run.',
  finding_action_invalid: 'The finding action must be waive or accept-risk.',
  finding_ref_invalid: 'A valid taskId and findingId are required.',
  finding_missing: 'That review finding does not exist.',
  finding_not_open: 'A fixed or verified finding cannot be waived or marked as accepted risk.',
  baseline_action_invalid: 'The baseline action must be apply or restore.',
  doctor_failed: 'The environment doctor check could not be completed.',
  thread_context_invalid: 'Context settings must provide arrays for locks and pins.',
  thread_ref_invalid: 'Topic reference is invalid: use a workspace-relative text file or a knowledge query.',
  thread_lock_turn_missing: 'Cannot lock a turn that does not exist in this topic.',
  fork_turn_invalid: 'The turn to fork from is invalid.',
  fork_turn_missing: 'That turn does not exist in this topic.',
  fork_prompt_invalid: 'The edited prompt must be text.',
  fork_unavailable: 'This service cannot fork a topic from a turn.',
  output_query_too_long: 'Search query is too long (max 200 characters).',
  output_limit_invalid: 'limit must be a non-negative integer.',
  output_offset_invalid: 'offset must be a non-negative integer.',
  relay_segments_invalid:
    'Relay segments are invalid: each slot needs an objective, and text fields must be text.',
  relay_segments_too_many: 'A relay can define at most 8 segments.',
  relay_segment_harness_invalid:
    'A relay segment names a harness that is not in this run’s participant list.',
  relay_segments_mode_invalid: 'relaySegments can only be used in relay mode.',
  relay_segment_no_candidate:
    'A relay segment has no harness assigned and no suitable candidate could be chosen automatically; specify harnessId explicitly.',
  roundtable_roles_invalid: 'Roundtable roles are invalid: each entry needs a harnessId.',
  roundtable_roles_too_many: 'A roundtable can define at most 8 roles.',
  roundtable_role_harness_invalid:
    'A roundtable role names a harness that is not in this run’s participant list.',
  roundtable_roles_mode_invalid: 'roundtableRoles can only be used in roundtable mode.',
  collab_input_legacy_unsupported:
    'The legacy /api/run endpoint compiles relay/roundtable into workflow modules and does not apply relaySegments/roundtableRoles; create a branch or call the orchestration input with mode relay/roundtable instead.',

  // P2-14：新功能与项目/知识/事件/材料/工作流错误码补齐英文。
  artifact_error: 'The artifact could not be processed.',
  bad_cursor: 'The pagination cursor is invalid; reload from the first page.',
  timeline_limit_invalid: 'limit must be an integer between 1 and 100.',
  timeline_offset_invalid: 'offset must be a non-negative integer.',
  bad_source: 'The requested source is invalid or unavailable.',
  branch_cwd_shared: 'The new branch cannot use a directory shared with another run.',
  cross_project_revoked: 'The cross-project share grant was revoked or is no longer valid.',
  cwd_invalid: 'The working directory is invalid.',
  dependency_failed: 'A dependency run failed, so this run cannot continue.',
  events_persist_invalid: 'enabled must be a boolean value.',
  events_persist_unavailable: 'This service cannot toggle event persistence.',
  export_dir_relative: 'The export directory must be an absolute path.',
  export_dir_symlink: 'The export directory cannot be a symbolic link or junction.',
  export_dir_unresolvable: 'The export directory cannot be resolved.',
  graph_invalid: 'The task graph is invalid.',
  harness_ids_invalid: 'harnessIds must be an array of harness ids.',
  knowledge_param_invalid: 'A knowledge query parameter is too long or invalid.',
  knowledge_scope_required:
    'Knowledge search needs a scope: specify at least one of projectId, workspace, runId or threadId.',
  knowledge_stage_invalid: 'stage must be draft or confirmed.',
  knowledge_store_missing: 'Knowledge storage is not initialized.',
  knowledge_type_invalid: 'Unknown knowledge entry type.',
  knowledge_verification_invalid: 'verification must be pending, verified or disputed.',
  limit_invalid: 'limit must be an integer between 1 and 50.',
  materials_need_vision:
    'One or more materials are images, but none of the selected harnesses support image input.',
  materials_too_many:
    'At most 12 materials can be attached at once; split the request or put long documents in the workspace.',
  prompt_required: 'Enter a prompt first.',
  prompt_too_long: 'The prompt is too long.',
  query_invalid: 'The search query is too long (max 100 characters).',
  run_not_trial: 'The specified run is not a trial run.',
  share_hardlink: 'A shared path is a hard link and cannot be shared safely.',
  share_overlaps_target: 'The shared path overlaps with the target project directory.',
  share_project_required: 'Choose a target project for the share.',
  share_sensitive_file: 'The shared path points to a sensitive file that cannot be shared.',
  share_sensitive_files: 'One or more shared paths point to sensitive files that cannot be shared.',
  step_rerun_impossible: 'The unfinished steps of this run cannot be rerun right now.',
  task_condition_skipped: 'The task condition was not met, so the task was skipped.',
  thread_context_save_failed: 'Saving topic context failed; check that the data directory is writable.',
  thread_id_invalid: 'Invalid topic id.',
  thread_running: 'This topic is still running; stop it before deleting.',
  time_filter_invalid: 'The time filter is invalid; from cannot be later than to.',
  trial_missing: 'This trial run record no longer exists.',
  workflow_history_missing: 'No version history exists for this workflow.',
  workflow_version_invalid: 'The workflow version number must be a positive integer.',
  workflow_version_missing: 'The requested workflow version does not exist.',
  project_budget_invalid: 'Project budget must be an object.',
  project_cwd_forbidden: 'The project working directory must be inside the global workspace roots.',
  project_cwd_invalid: 'The project working directory must be an absolute path.',
  project_cwd_missing: 'The project working directory does not exist.',
  project_cwd_outside_roots: 'The project working directory must be inside its allowed roots.',
  project_cwd_required: 'The project working directory is required.',
  project_forbidden: 'This project is outside the allowed scope.',
  project_mismatch: 'The project does not match this operation.',
  project_name_required: 'The project name is required.',
  project_root_forbidden: 'A project root must be inside the global workspace roots.',
  project_root_missing: 'A project root directory does not exist.',
  project_roots_invalid: 'allowedRoots must be a list of directories.',
  project_roots_required: 'Select at least one project directory.',
  project_scope_required: 'A project scope is required.',
  workflow_blocked: 'This workflow is blocked by its current permissions or configuration.',
  workflow_forbidden: 'This workflow is outside the allowed scope.',
  workflow_id_invalid: 'Invalid workflow id.',
  workflow_limit: 'The workflow template limit has been reached.',
  workflow_name_required: 'The workflow name is required.',
  workflow_save_failed: 'Saving the workflow template failed.',
  workflow_version_limit: 'The workflow version history limit has been reached.',
  workflow_note_invalid: 'The version note must be a string of at most 300 characters.',
  trigger_invalid: 'The trigger configuration is invalid.',
  trigger_limit: 'The trigger limit has been reached.',
  trigger_max_runs: 'The trigger has reached its maximum run count.',
  trigger_min_interval: 'The trigger fired again before its minimum interval elapsed.',
  trigger_template_missing: 'The workflow template bound to this trigger no longer exists.',
  base_url_has_credentials: 'The base URL must not contain embedded credentials.',
  invalid_base_url: 'The base URL is invalid.',
  limits_unavailable: 'The requested resource limits cannot be enforced on this machine.',
  unsupported_feature: 'This feature is not supported by the current service.',
  preview_failed: 'The preview could not be generated.',
  recovery_needs_confirmation: 'This recovery requires explicit confirmation before it can run.',
  simulation_input_invalid: 'The simulation input is invalid.',
  watch_no_scope: 'The file trigger has no watch path configured.',
  watch_missing: 'The watch path does not exist or is not accessible.',
  watch_outside: 'The watch path is outside the allowed roots.',
  watch_error: 'The watch path could not be monitored.',
  draft_unconfirmed: 'This draft has not been confirmed yet.',
  draft_stale: 'The draft changed elsewhere; refresh and confirm again.',
  draft_invalid: 'The draft is invalid.',
  draft_already_consumed: 'This draft has already been run; fork it to run again.',
  draft_abandoned: 'This draft was abandoned.',
  draft_running_readonly: 'The draft is running and is read-only.',
  turn_run_active: 'This conversation already has an active run.',
  confirm_required: 'Explicit confirmation is required before running.',
  draft_missing: 'Draft not found.',
  draft_revision_invalid: 'The draft revision is invalid.',
  draft_too_large: 'The draft exceeds the size limit.',
  draft_limit: 'The draft storage is full.',
  draft_locked: 'The draft file is busy; try again shortly.',
  thread_archived: 'This conversation is archived.',
  thread_limit: 'The conversation limit has been reached.',
  patch_invalid: 'The graph patch is invalid.',
  patch_unsupported: 'This graph patch is not supported yet.',
  patch_rejected: 'The graph patch was rejected.',
  patch_ambiguous: 'The graph patch is ambiguous.',
  patch_field_forbidden: 'The patch touches a forbidden field.',
  patch_confirm_required: 'This high-risk change needs explicit confirmation.',
  patch_dangling_ref: 'The patch references a missing node.',
  patch_mixed_input: 'Send either graph or ops, not both.',
  planner_fallback: 'Planning failed; a single-task draft was used instead.',
  approval_already_decided: 'This approval request was already decided.',
  approval_expired: 'This approval request has expired.',
  approval_not_pending: 'There is no pending approval request for this node.',
  approval_note_invalid: 'Approval notes must be a string of at most 200 characters.',
  approval_orphaned: 'The process waiting for this approval is gone; rerun the workflow instead.',
  approval_pending_external: 'This run belongs to another iColink process; approve it there.',
  approval_runtime_unavailable: 'Approval runtime is not available in this service.',
  approval_limit_exceeded: 'A graph can contain at most 8 approval nodes.',
  approval_target_invalid: 'An after-approval node must point to the task being confirmed.',
  approval_timeout_invalid: 'Approval timeout must be between 60000 and 604800000 milliseconds.',
  ask_user_runtime_unavailable: 'Ask-user runtime is not available in this service.',
  ask_user_not_pending: 'This question is not waiting for an answer.',
  ask_user_expired: 'This question has expired and no longer accepts answers.',
  ask_user_cancelled: 'This question was cancelled and no longer accepts answers.',
  ask_user_orphaned: 'The process waiting for this answer is gone; rerun the workflow.',
  ask_user_pending_external: 'This run belongs to another iColink process; answer it there.',
  ask_user_already_answered: 'This question was already answered.',
  ask_user_answer_invalid: 'The answer is invalid; check the options or extra text.',
  ask_user_answer_too_long: 'The extra answer must be at most 2000 characters.',
  ask_user_answer_required: 'Choose an option or enter an answer.',
  ask_user_question_required: 'A question is required.',
  ask_user_question_too_long: 'The question must be at most 500 characters.',
  ask_user_options_invalid: 'Options must be 2–6 items (or left empty).',
  ask_user_option_invalid: 'An option is malformed.',
  ask_user_option_id_invalid: 'An option id is invalid.',
  ask_user_option_label_invalid: 'An option label is missing or too long.',
  ask_user_option_duplicate: 'Option ids or labels are duplicated.',
  ask_user_option_desc_invalid: 'An option description is too long.',
  ask_user_flags_invalid: 'Ask-user flags must be booleans.',
  ask_user_recommended_invalid: 'The recommended option must belong to the options.',
  ask_user_timeout_invalid: 'Ask-user timeout or timeout action is invalid.',
  ask_user_field_forbidden: 'The question contains a forbidden field.',
  ask_user_invalid: 'The ask-user node is invalid.',
  ask_user_limit_exceeded: 'A graph can contain at most 3 ask-user nodes.',
  followup_instruction_required: 'Enter what you want to follow up on or change.',
  followup_instruction_too_long: 'The follow-up message must be at most 8000 characters.',
  followup_project_mismatch: 'A follow-up must stay in the original project.',
  followup_already_used: 'This run already produced a follow-up plan; confirm, edit, or abandon it.',
  followup_in_progress: 'This run is already processing a follow-up; wait for it to finish.',
  followup_unavailable: 'This service does not support mid-run follow-ups.',
  followup_draft_invalid: 'The follow-up draft did not pass validation.',
  followup_draft_failed: 'Could not save the follow-up draft.',
  switch_no_cases: 'A switch node needs 1–8 cases.',
  switch_ref_invalid: 'A switch node must reference an existing upstream task.',
  switch_op_invalid: 'Unsupported switch comparison operator.',
  switch_case_invalid: 'Switch case id or default case is invalid.',
  switch_target_invalid: 'Each switch case needs a valid downstream task target.',
  fanout_item_invalid: 'Fan-out needs participants, items, or an upstream over field.',
  fanout_too_large: 'Fan-out expands at most 16 items at a time.',
  transform_template_invalid: 'Transform template or output definition is invalid.',
  transform_unsafe_expression: 'Transform templates only allow whitelisted placeholders.',
  transform_too_large: 'Transform output exceeds the 16000 character limit.',
  panel_judge_not_independent: 'The judge must use a different harness from all participants.',
  panel_participants_invalid: 'A discussion needs 2–8 participants.',
  panel_topic_required: 'A discussion needs a topic.',
  panel_rounds_invalid: 'Discussion rounds must be between 1 and 5.',
  panel_quorum_invalid: 'The quorum is out of range.',
  panel_role_invalid: 'The discussion role is invalid.',
  trigger_type_phase_gated: 'Only manual triggers are supported in this phase.',
  logical_node_phase_gated: 'This node type is not available in this phase.',
  automation_full_access_forbidden: 'Automations cannot use full access.',
  automation_reauthorization_required: 'The template changed; re-authorize the automation.',
  automation_lineage_failed: 'The automation run could not record its draft lineage, so it was not started.',
  harness_forbidden: 'This client is not allowed to use that harness.',
  harness_required: 'No harness is available; add or detect one in settings.',
  cursor_invalid: 'The pagination cursor is invalid.',
  filter_invalid: 'The filter value is invalid.',
  idempotency_key_invalid: 'The idempotency key must be 8–128 letters, digits, or _ : . -',
  materials_invalid: 'Materials must be an array.',
  turn_limit: 'This conversation has reached its turn limit.',
  draft_expand_overflow: 'The expanded graph exceeds 32 tasks.',
  draft_graph_invalid: 'The compiled task graph is invalid.',
  draft_harness_required: 'No harness is available for this draft.',
  draft_harness_unknown: 'A referenced harness is unknown.',
  draft_id_invalid: 'A node id is invalid.',
  draft_id_reserved: 'A node id uses a reserved name.',
  draft_id_duplicate: 'A node id is duplicated.',
  draft_node_kind_invalid: 'A node kind is invalid.',
  draft_empty: 'The draft graph is empty.',
  draft_too_many_nodes: 'The draft has too many nodes.',
  draft_too_many_edges: 'The draft has too many edges.',
  draft_too_many_harnesses: 'A draft can use at most 8 harnesses.',
  draft_param_invalid: 'A draft parameter is invalid.',
  draft_revision_exhausted: 'The draft revision limit has been reached.',
  draft_revision_missing: 'The requested draft revision does not exist.',
  draft_store_blocked: 'The draft store path was blocked for safety.',
  draft_store_error: 'Writing the draft store failed.',
  thread_store_blocked: 'The thread store path was blocked for safety.',
  draft_self_loop: 'A node depends on itself.',
  draft_cycle: 'The graph contains a cycle.',
  draft_dangling_ref: 'The graph references a missing node.',
  draft_review_conflict: 'A task has conflicting review settings.',
  review_not_independent: 'The reviewer must be independent from the task harness.',
  parallel_participants_invalid: 'A parallel group needs 2–8 participants.',
  loop_rounds_invalid: 'Loop iterations must be between 1 and 5.',
  loop_body_invalid: 'The loop body must have 1–8 nodes.',
  loop_until_invalid: 'The loop until condition is invalid.',
  loop_nested_unsupported: 'Loops cannot be nested here.',
  aggregate_no_inputs: 'Aggregation needs at least one upstream node.',
  aggregate_mode_invalid: 'The aggregation mode is invalid.',
  aggregate_quorum_invalid: 'The aggregation quorum is invalid.',
  trigger_multiple: 'A draft can have at most one trigger node.',
  trigger_has_input: 'The trigger must be a start node.',
  trigger_no_output: 'The trigger needs at least one outgoing edge.',
  patch_reference_conflict: 'The patch conflicts with a composite block reference.',
  patch_port_limit: 'A single-input node already has an upstream.',
  patch_too_large: 'The graph patch is too large.',
  patch_llm_disabled: 'Natural-language graph edits are disabled.',
  patch_unknown_harness: 'The patch references an unknown harness.',
  patch_stale: 'The draft changed elsewhere.',
  draft_schema_unsupported: 'The draft schema version is not supported.',
  planner_invalid_request: 'The planner request is invalid.',
  module_unknown: 'Unknown module.',
  module_params_invalid: 'Module parameters are invalid.',
  module_too_large: 'The module expands to too many nodes.',
  module_missing_builder: 'The module has no builder.',
  module_build_failed: 'Building the module failed.',
  automation_sandbox_invalid: 'Automation sandbox mode must be inherit, off, prefer, or required.',
  automation_store_missing: 'Automation storage is not initialized.',
  inbox_action_invalid: 'This action is not valid for the inbox item.',
  inbox_already_resolved: 'This inbox item has already been resolved.',
  inbox_item_expired: 'This inbox item has expired and was not auto-approved.',
  inbox_item_invalid: 'The inbox item id is invalid.',
  inbox_item_missing: 'The inbox item does not exist or is no longer active.',
  inbox_item_not_pending: 'This inbox item is not pending.',
  inbox_kind_invalid: 'Unknown inbox item kind.',
  knowledge_unavailable: 'Knowledge review is not available.',
  trigger_files_invalid: 'File trigger needs at least one valid path.',
  trigger_type_invalid: 'Unknown automation trigger type.',
  node_missing: 'Node not found in this run.',
  node_not_pending: 'The node has already started or finished and cannot be changed.',
  node_reassign_unavailable: 'Node reassignment is not available.',
  harness_not_participant: 'The harness is not a participant of this run.',
  reassign_project_mismatch: 'Node reassignment must stay in the original project.',
  node_rerun_unavailable: 'Node rerun is not available.',
  node_steer_unavailable: 'Node steering is not available.',
  steer_text_invalid: 'Steer text is empty or too long.',
  steer_text_required: 'Enter the steering instruction first.',
  steer_text_too_long: 'Steering text must be at most 2000 characters.',
  steer_target_invalid: 'Steering target must be run or an existing task id.',
  steer_mode_invalid: 'Steering mode must be next-step.',
  steer_project_mismatch: 'A steering message must stay in the original project.',
  steer_unavailable: 'Controlled steering is not available.',
  compare_ids_invalid: 'Provide 2–4 valid run ids (ids=a,b[,c,d]).',
  compare_ids_too_few: 'Select at least 2 runs to compare.',
  compare_ids_too_many: 'Compare at most 4 runs at a time.',
  workspace_isolation_invalid:
    'workspaceIsolation must be shared (one shared workspace) or task (separate directory per writing task).',
  exploration_rate_invalid:
    'explorationRate must be a finite number between 0 and 0.5 (0 turns exploration sampling off).',
  workspace_isolation_disabled: 'Workspace isolation is not enabled for this run.',
  conflict_action_invalid: 'Conflict action must be keep-base, mark-resolved or accept-task.',
  conflict_task_invalid: 'Invalid task id for conflict decision.',
  conflict_path_invalid:
    'The conflict path is invalid; only safe relative paths inside the workspace are allowed.',
  conflict_missing: 'No matching merge conflict was found for this run.',
  conflict_already_resolved: 'This merge conflict has already been resolved.',
  conflict_apply_failed: 'Applying the task-side result failed; check the workspace state and try again.',
};

/** 没有登记过的 code 也给人一句英文，而不是把下划线键名或中文原文丢过来。 */
function humanize(code) {
  const text = String(code).replace(/_/g, ' ').trim();
  if (!text) return '';
  const sentence = text.charAt(0).toUpperCase() + text.slice(1);
  return `${sentence}.`;
}

/**
 * @param {string} code 服务端稳定错误码
 * @param {string} fallback 服务端原文（中文，可能更具体）
 * @param {string} locale 界面语言
 * @returns {string} 该语言下的提示
 */
export function translateErrorCode(code, fallback, locale) {
  if (locale !== 'en') return fallback;
  if (code && EN[code]) return EN[code];
  if (code) return humanize(code);
  return fallback;
}

/**
 * @param {string} code 服务端稳定错误码
 * @param {string} fallback 服务端原文（中文，可能更具体）
 * @returns {string} 当前界面语言下的提示
 */
export function localizeApiError(code, fallback) {
  return translateErrorCode(code, fallback, getLocale());
}

/** 把非 2xx 响应变成带本地化文案与稳定 code 的错误（R2-24 / R2-26）。 */
async function responseError(response) {
  let message = t('请求失败（{status}）', { status: response.status });
  let code = 'http';
  let data = null;
  try {
    data = await response.json();
    if (data && typeof data.error === 'string') message = data.error;
    if (data && typeof data.code === 'string') code = data.code;
  } catch {
    /* 响应不是 JSON */
  }
  // code 仍是 http 说明响应不是标准 {error, code} JSON（或根本不是 JSON）。
  // message 此时已经是按当前语言生成的兜底句，不能再交给 humanize('http')
  // 变成一句没有信息的 "Http."（A-03）；中文界面仍保留服务端原文。
  let localized = message;
  if (code === 'http') {
    if (getLocale() === 'en') localized = t('请求失败（{status}）', { status: response.status });
  } else {
    localized = localizeApiError(code, message);
  }
  const error = new Error(localized);
  error.code = code;
  error.status = response.status;
  error.serverMessage = message;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.problems)) error.problems = data.problems;
    if (data.impact && typeof data.impact === 'object') error.impact = data.impact;
    if (data.requiresRiskAck !== undefined) error.requiresRiskAck = data.requiresRiskAck;
    if (data.currentRevision !== undefined) error.currentRevision = data.currentRevision;
    if (data.reason !== undefined) error.reason = data.reason;
    if (Array.isArray(data.candidates)) error.candidates = data.candidates;
    if (Array.isArray(data.suggestions)) error.suggestions = data.suggestions;
  }
  return error;
}

/**
 * 统一处理响应（R2-24 / R2-26）：401 回启动页、非 2xx 本地化错误、204 返回 null，
 * 其余解析 JSON（失败抛可读错误）。api() 与上传共用同一套，行为不分叉。
 */
export async function handleApiResponse(
  response,
  { showBoot, setConn, timeoutAborted = false, blob = false },
) {
  setConn(true);
  if (response.status === 401) {
    showBoot(t('令牌已失效'), t('从托盘菜单「退出 icolink」后再重新打开 icolink。'), true);
    const error = new Error(t('令牌已失效'));
    error.code = 'unauthorized';
    throw error;
  }
  if (!response.ok) throw await responseError(response);
  if (!blob && response.status === 204) return null;
  try {
    return blob ? await response.blob() : await response.json();
  } catch {
    if (timeoutAborted) {
      const error = new Error(t('请求超时，本地服务没有在预期时间内响应'));
      error.code = 'timeout';
      throw error;
    }
    const error = new Error(t('服务返回了无法解析的内容'));
    error.code = 'bad_response';
    throw error;
  }
}
