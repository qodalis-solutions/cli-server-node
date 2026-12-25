import type { FlowStepType } from '@qodalis/cli-server-abstractions';

/**
 * The demo host's own flow step, added with `CliFlowsBuilder.addStep`: `demo.roll_dice` rolls a die with `sides` sides
 * (default 6) and answers `{ value }`. It is pure (no side effect), so the engine runs it inline.
 */
export const rollDiceStep: FlowStepType = {
    type: 'demo.roll_dice',
    title: 'Roll the dice',
    group: 'Demo',
    ports: ['out'],
    inline: true,
    configSchema: {
        type: 'object',
        properties: { sides: { type: 'integer', title: 'Sides', description: 'How many sides the die has (2 to 100)', minimum: 2, maximum: 100 } },
    },
    outputSchema: { type: 'object', properties: { value: { type: 'integer' } } },
    async execute(ctx) {
        const sides = typeof ctx.config.sides === 'number' ? ctx.config.sides : 6;
        return { port: 'out', output: { value: 1 + Math.floor(Math.random() * sides) } };
    },
};

/** A flow written in code (`CliFlowsBuilder.addFlow`): read-only in the Console, origin `code`. */
export const helloFromCodeFlow = {
    name: 'hello-from-code',
    title: 'Hello from code',
    description: 'A flow the demo host adds in code: it shows the origin "code".',
    trigger: { type: 'manual' },
    steps: [{ id: 'say', type: 'notify', title: 'Hello from code', message: 'This flow lives in demo/src/demo-flows.ts.' }],
};

/** A custom action added in code (`addAction`): the step type `custom.greet`, read-only in the Console (origin `code`). Actions made in the Console need no code. */
export const greetAction = {
    name: 'greet',
    title: 'Greet someone',
    description: 'Says hello with a terminal command.',
    icon: '👋',
    group: 'Demo',
    permissions: ['commands:execute'],
    inputs: [{ name: 'name', title: 'Name', type: 'string', required: true, default: 'world' }],
    run: { type: 'command', commands: ['echo Hello, {{ input.name }}'] },
    output: { greeting: '{{ result.text }}' },
};

/**
 * `custom.create_account` (`addAction`): the step the employee-onboarding flow uses. It only echoes what a real one would do (a command
 * here; an HTTP call to the company's directory would be the same shape) and answers the account's name.
 */
export const createAccountAction = {
    name: 'create_account',
    title: 'Create an account',
    description: 'Creates the account of a new employee (the demo only echoes it).',
    icon: '🪪',
    group: 'Demo',
    permissions: ['commands:execute'],
    inputs: [
        { name: 'name', title: 'Name', type: 'string', required: true },
        { name: 'email', title: 'Email', type: 'string', required: true },
        { name: 'team', title: 'Team', type: 'string', default: 'general' },
    ],
    run: { type: 'command', commands: ['echo create-account {{ input.email }} team={{ input.team }}'] },
    output: { account: '{{ input.email }}', team: '{{ input.team }}' },
};
