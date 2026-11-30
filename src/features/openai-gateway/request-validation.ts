import { HttpError } from '../../kernel/http';

type InputErrorCode =
  | 'unsupported_item_type'
  | 'invalid_replay_item'
  | 'stored_reference_not_supported'
  | 'unsupported_tool'
  | 'encrypted_history_scope_conflict'
  | 'encrypted_history_route_unknown'
  | 'invalid_request';

export class GatewayInputError extends HttpError {
  constructor(
    readonly code: InputErrorCode,
    readonly param: string,
    message: string,
  ) {
    super(400, `${message} (${param})`);
  }
}

type InputObject = Record<string, unknown>;
const isObject = (value: unknown): value is InputObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

function invalidReplay(param: string, message: string): never {
  throw new GatewayInputError('invalid_replay_item', param, message);
}

function rejectFileReference(part: InputObject, param: string) {
  if (part.file_id != null)
    throw new GatewayInputError(
      'stored_reference_not_supported',
      param + '.file_id',
      'Supply file content or a URL instead of a project file ID.',
    );
}

function validateContent(parts: unknown, param: string) {
  if (!Array.isArray(parts)) return;
  for (const [index, part] of parts.entries()) {
    if (!isObject(part)) continue;
    const path = `${param}[${index}]`;
    rejectFileReference(part, path);
    if (isObject(part.file)) rejectFileReference(part.file, path + '.file');
  }
}

// Tool declarations authorize execution. History items below only replay an existing result.
const allowedTools = new Set([
  'function',
  'custom',
  'apply_patch',
  'local_shell',
  'web_search',
  'web_search_preview',
]);
export function validateTools(tools: unknown, param = 'tools') {
  if (!Array.isArray(tools))
    throw new GatewayInputError('invalid_request', param, 'Expected an array of tools.');
  for (const [index, tool] of tools.entries()) {
    const path = `${param}[${index}]`;
    if (!isObject(tool))
      throw new GatewayInputError('invalid_request', path, 'Invalid tool definition.');
    switch (tool.type) {
      case 'namespace':
        validateTools(tool.tools, path + '.tools');
        continue;
      case 'tool_search':
        if (tool.execution === 'client') continue;
        break;
      case 'shell':
        if (isObject(tool.environment) && tool.environment.type === 'local') continue;
        break;
      case 'image_generation': {
        const mask = tool.input_image_mask;
        if (mask == null) continue;
        const maskPath = path + '.input_image_mask';
        if (!isObject(mask))
          throw new GatewayInputError('invalid_request', maskPath, 'Invalid image mask.');
        rejectFileReference(mask, maskPath);
        if (!hasText(mask.image_url) || !/^(?:https?:\/\/|data:image\/)/i.test(mask.image_url))
          throw new GatewayInputError(
            'invalid_request',
            maskPath + '.image_url',
            'Supply a mask image URL or data URL.',
          );
        continue;
      }
      default:
        if (typeof tool.type === 'string' && allowedTools.has(tool.type)) continue;
    }
    throw new GatewayInputError(
      'unsupported_tool',
      path + '.type',
      'This tool is unavailable through the gateway.',
    );
  }
}

function validateAgentMessage(item: InputObject, path: string) {
  if (!hasText(item.author)) invalidReplay(path + '.author', 'Supply the agent message author.');
  if (!hasText(item.recipient))
    invalidReplay(path + '.recipient', 'Supply the agent message recipient.');
  if (!Array.isArray(item.content) || !item.content.length)
    invalidReplay(path + '.content', 'Supply the inline agent message content.');
  for (const [index, part] of item.content.entries()) {
    const partPath = `${path}.content[${index}]`;
    if (!isObject(part)) invalidReplay(partPath, 'Invalid agent message content.');
    if (part.type === 'input_text') {
      if (typeof part.text !== 'string')
        invalidReplay(partPath + '.text', 'Supply inline agent message text.');
    } else if (part.type === 'encrypted_content') {
      if (!hasText(part.encrypted_content))
        invalidReplay(partPath + '.encrypted_content', 'Supply encrypted agent message content.');
    } else {
      invalidReplay(partPath + '.type', 'Unsupported agent message content type.');
    }
  }
}

function isInlineImage(result: unknown) {
  return (
    typeof result === 'string' &&
    result.length % 4 !== 1 &&
    (!result.endsWith('=') || result.length % 4 === 0) &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(result)
  );
}

const imageStatuses = new Set(['completed', 'generating', 'in_progress', 'failed']);

function validateReplayItem(item: InputObject, path: string) {
  // An item ID may accompany an inline payload. A standalone ID requests upstream state.
  if (item.type == null && typeof item.id === 'string' && Object.keys(item).length === 1)
    throw new GatewayInputError(
      'stored_reference_not_supported',
      path + '.id',
      'Supply the complete history item.',
    );
  switch (item.type ?? 'message') {
    case 'item_reference':
      throw new GatewayInputError(
        'stored_reference_not_supported',
        path + '.type',
        'Supply the complete history item.',
      );
    case 'message':
      if (item.content == null)
        invalidReplay(path + '.content', 'Supply the inline message content.');
      return;
    case 'agent_message':
      validateAgentMessage(item, path);
      return;
    case 'compaction':
    case 'compaction_summary':
    case 'context_compaction':
      if (!hasText(item.encrypted_content))
        invalidReplay(path + '.encrypted_content', 'Supply the encrypted compaction content.');
      return;
    case 'reasoning':
      if (item.id != null && !hasText(item.encrypted_content))
        invalidReplay(path + '.encrypted_content', 'Replay reasoning with its encrypted content.');
      return;
    case 'image_generation_call':
      if (!isInlineImage(item.result))
        invalidReplay(path + '.result', 'Supply the inline base64 image result.');
      if (typeof item.status !== 'string' || !imageStatuses.has(item.status))
        invalidReplay(path + '.status', 'Invalid image generation status.');
      return;
    case 'configuration_update':
      if (!isObject(item.reasoning) || !hasText(item.reasoning.effort))
        invalidReplay(
          path + '.reasoning.effort',
          'Supply the reasoning effort for this configuration update.',
        );
      return;
    case 'compaction_trigger':
      // The trigger has no payload. It asks for compaction of the supplied input.
      return;
    case 'additional_tools':
    case 'tool_search_output':
    case 'function_call':
    case 'function_call_output':
    case 'custom_tool_call':
    case 'custom_tool_call_output':
    case 'apply_patch_call':
    case 'apply_patch_call_output':
    case 'local_shell_call':
    case 'local_shell_call_output':
    case 'shell_call':
    case 'shell_call_output':
    case 'tool_search_call':
    case 'web_search_call':
      return;
    default:
      throw new GatewayInputError(
        'unsupported_item_type',
        path + '.type',
        'Unsupported Responses input item type.',
      );
  }
}

export function validateInput(input: unknown, responses: boolean) {
  if (responses && typeof input === 'string') return;
  const param = responses ? 'input' : 'messages';
  if (!Array.isArray(input))
    throw new GatewayInputError('invalid_request', param, 'Supply an array of input items.');
  for (const [index, item] of input.entries()) {
    const path = `${param}[${index}]`;
    if (!isObject(item))
      throw new GatewayInputError('invalid_request', path, 'Invalid input item.');
    if (isObject(item.audio) && item.audio.id != null)
      throw new GatewayInputError(
        'stored_reference_not_supported',
        path + '.audio.id',
        'Stored audio references are unavailable through the gateway.',
      );
    validateContent(item.content, path + '.content');
    validateContent(item.output, path + '.output');
    if (item.type === 'tool_search_output' || item.type === 'additional_tools')
      validateTools(item.tools, path + '.tools');
    if (responses) validateReplayItem(item, path);
  }
}
