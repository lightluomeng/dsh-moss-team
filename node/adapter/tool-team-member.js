import { isValidTeamMemberName, runWithMemberCreation } from './member-bindings.js';

let defineTool = (options) => options;
let ToolContextUnavailableError = class ToolContextUnavailableError extends Error {
  constructor(message) { super(message); this.name = 'ToolContextUnavailableError'; this.code = 'TOOL_CONTEXT_UNAVAILABLE'; }
};
let ToolArgsError = class ToolArgsError extends Error {
  constructor(violations) {
    const list = Array.isArray(violations) ? violations : [String(violations)];
    super('invalid arguments: ' + list.join('; '));
    this.name = 'ToolArgsError';
    this.code = 'INVALID_ARGS';
    this.violations = list;
  }
};
try {
  const tools = await import('@deepseek-ai/dsh-tools');
  if (typeof tools.defineTool === 'function') defineTool = tools.defineTool;
  if (typeof tools.ToolContextUnavailableError === 'function') ToolContextUnavailableError = tools.ToolContextUnavailableError;
  if (typeof tools.ToolArgsError === 'function') ToolArgsError = tools.ToolArgsError;
} catch { /* host package absent in unit runtimes: handler still requires real ctx.subagents */ }

export const name = 'tool-team-member';
export const inject = ['tools', 'subagents', 'systemPrompt'];
export const TEAM_MEMBER_TOOL = 'team_member';
export const TEAM_MEMBER_PROVIDER = 'spawn';
export const DELEGATION_SECTION = 'tool:subagent';
const DELEGATION_ORDER = 'TOOL_SUBAGENT';
const DELEGATION_RETIREMENT = 'The subagent delegation tools are no longer available. Their instructions no longer apply.';
const SUBAGENT_DEPTH_CONTEXT_ORDER = 'SUBAGENT_DELEGATION';

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, const: 'activation' },
    name: { type: 'string', required: true },
  },
};

function delegationDepthOf(agent) {
  const fromHeader = agent?.session?.header?.delegationDepth ?? 0;
  const runtime = agent?.options?.subagentDepth;
  return Math.max(Number.isFinite(fromHeader) ? fromHeader : 0, Number.isFinite(runtime) ? runtime : 0);
}

export function delegationGuidanceText(available, limit) {
  const names = (available && available.length ? available : [TEAM_MEMBER_TOOL]).map((toolName) => `\`${toolName}\``).join(' or ');
  return `Start independent delegations with ${names} together in one assistant message and continue useful work while they run. The concurrency limit of all the subagents is ${limit}. When only waiting for their results remains, end your turn instead of sleeping or polling; the next result starts a new turn. Collect the subagent results required to complete the task before giving the user a final answer.\n\nBash, formatters, code generators, and scripts can overwrite concurrent edits without conflict detection; coordinate their changes explicitly. The agent integrating the work must review the final diff and run relevant tests.`;
}

function limitOf(ctx) {
  const value = ctx?.subagents?.maxActiveSubagents;
  return Number.isFinite(value) ? value : 8;
}

function serviceOf(ctx, serviceName) {
  try {
    const hit = typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined;
    if (hit !== undefined && hit !== null) return hit;
  } catch { /* optional service */ }
  try { return ctx?.[serviceName] ?? null; } catch { return null; }
}

function defaultRouteOf(ctx, parent, config) {
  try {
    if (typeof config.memberRouteOf === 'function') {
      const custom = config.memberRouteOf(ctx, parent);
      if (custom && typeof custom.provider === 'string' && typeof custom.model === 'string') return custom;
    }
  } catch { /* invalid route ignored */ }
  const configured = config.memberRoute ?? config.defaultMemberRoute;
  if (configured && typeof configured.provider === 'string' && typeof configured.model === 'string') return configured;
  const settings = serviceOf(ctx, 'subagentModelSelection');
  if (!settings || typeof settings.defaultRoute !== 'function') return undefined;
  try {
    const route = settings.defaultRoute();
    if (!route || typeof route.provider !== 'string' || typeof route.model !== 'string') return undefined;
    return route;
  } catch {
    return undefined;
  }
}

function maxDepthOf(ctx) {
  const resolve = ctx?.subagents?.resolveMaxDepth;
  if (typeof resolve !== 'function') return undefined;
  try {
    return resolve.call(ctx.subagents, undefined);
  } catch {
    return undefined;
  }
}

function buildDefinition(ctx, config) {
  return defineTool({
    name: TEAM_MEMBER_TOOL,
    guidance: {
      section: DELEGATION_SECTION,
      order: DELEGATION_ORDER,
      retirement: DELEGATION_RETIREMENT,
      text: (available) => delegationGuidanceText(available, limitOf(ctx)),
    },
    description: 'Delegate a self-contained task to a team member (a new subagent that works under you in its own context). The member returns its result, not its intermediate steps. This tool starts an independently managed subagent, returns its confirmed activation, and fails closed when the spawn provider is unavailable. Member names must start with developer-, analyst-, or reviewer- followed by a positive number so the member gets the matching role prompt and Host binding.',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'The member name, unique among agents in your tree: `developer-<n>`, `analyst-<n>`, or `reviewer-<n>` (for example developer-1, analyst-1, reviewer-1). Leader names are rejected.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The complete, self-contained task for the member. It does not share this conversation context, so include everything it needs.',
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `started team member ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec?.agent;
      if (!parent) throw new ToolContextUnavailableError('team_member requires a calling agent (exec.agent was undefined)');
      if (!isValidTeamMemberName(args?.name)) throw new ToolArgsError(['member name must be a 1-32 character string matching ^(developer|analyst|reviewer)-[1-9][0-9]*$']);
      const route = defaultRouteOf(ctx, parent, config);
      const agentOptions = route === undefined ? undefined : { provider: route.provider, model: route.model, ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}) };
      const maxDepth = maxDepthOf(ctx);
      const started = await runWithMemberCreation(
        { parentSessionId: parent.session?.id ?? parent.id ?? null, name: args.name },
        () => ctx.subagents.startActivation({
          provider: TEAM_MEMBER_PROVIDER,
          label: '',
          name: args.name,
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          signal: exec.signal,
          delivery: 'parent',
          ...(agentOptions === undefined ? {} : { agentOptions }),
          ...(maxDepth === undefined ? {} : { maxDepth }),
        }),
      );
      if (!started || typeof started.name !== 'string' || !started.name) throw new Error('team_member spawn provider returned no activation name');
      return { kind: 'activation', name: started.name };
    },
  });
}

export function apply(ctx, config = {}) {
  if (typeof ctx?.tools?.register !== 'function') return false;
  const contextApi = ctx.systemPrompt;
  let mounted = null;
  const warn = (message) => { try { ctx.logger?.warn?.(message); } catch { /* diagnostics only */ } };

  const registerGuidanceFallback = (definition) => {
    if (definition.guidance !== undefined) return () => {};
    if (!contextApi || typeof contextApi.section !== 'function' || typeof contextApi.getSectionOrder !== 'function') return () => {};
    const order = contextApi.getSectionOrder(DELEGATION_ORDER);
    if (!Number.isFinite(order)) return () => {};
    const dispose = contextApi.section({
      name: DELEGATION_SECTION,
      order,
      retirement: DELEGATION_RETIREMENT,
      text: delegationGuidanceText([TEAM_MEMBER_TOOL], limitOf(ctx)),
    });
    return typeof dispose === 'function' ? dispose : () => {};
  };

  const mount = (provider) => {
    if (mounted !== null) return;
    const definition = buildDefinition(ctx, config);
    const register = () => ctx.tools.register(definition);
    const disposeTool = typeof ctx.effect === 'function' ? ctx.effect(register, 'moss-team: tool-team-member') : register();
    const disposeGuidance = registerGuidanceFallback(definition);
    const disposers = [typeof disposeTool === 'function' ? disposeTool : () => {}, disposeGuidance];
    mounted = {
      provider,
      definition,
      dispose() {
        for (const dispose of disposers) {
          try { dispose(); } catch { /* release best effort */ }
        }
      },
    };
  };

  const providerNow = () => {
    if (typeof ctx?.subagents?.getProvider !== 'function') return undefined;
    try { return ctx.subagents.getProvider(TEAM_MEMBER_PROVIDER); } catch { return undefined; }
  };

  const present = providerNow();
  if (present !== undefined) mount(present);
  else warn('[dsh-moss-team] team_member not registered: spawn provider unavailable');

  if (typeof ctx.on === 'function') {
    try {
      ctx.on('subagent/provider-added', (provider) => {
        if (provider?.name === TEAM_MEMBER_PROVIDER && mounted === null && typeof ctx?.tools?.register === 'function') mount(provider);
      }, { global: true });
      ctx.on('subagent/provider-removed', (providerName) => {
        if (providerName !== TEAM_MEMBER_PROVIDER || mounted === null) return;
        mounted.dispose();
        mounted = null;
      }, { global: true });
    } catch { /* optional events */ }
  }

  if (contextApi && typeof contextApi.context === 'function' && typeof contextApi.getContextOrder === 'function') {
    try {
      const order = contextApi.getContextOrder(SUBAGENT_DEPTH_CONTEXT_ORDER);
      if (Number.isFinite(order)) {
        const disposeContext = contextApi.context({
          name: `tool:${TEAM_MEMBER_TOOL}:depth`,
          order,
          text: (context) => {
            if (context?.agent === undefined || mounted === null) return '';
            const maxDepth = maxDepthOf(ctx);
            if (maxDepth === undefined) return '';
            const depth = delegationDepthOf(context.agent);
            if (depth < maxDepth) return '';
            return `Delegation depth for \`${TEAM_MEMBER_TOOL}\`: current ${depth}, maximum ${maxDepth}, remaining levels 0. Do not call \`${TEAM_MEMBER_TOOL}\` at this depth; carry out the work directly.`;
          },
        });
        if (typeof disposeContext === 'function' && typeof ctx.effect === 'function') ctx.effect(() => disposeContext, 'moss-team: tool-team-member depth context');
      }
    } catch { /* optional depth hint */ }
  }

  return mounted !== null;
}
