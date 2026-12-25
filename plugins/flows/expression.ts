/** The expression language lives in the abstractions (`expressions`) so jobs and other plugins use it without flows; flows re-exports it. */
export {
    FlowExpressionError,
    MAX_EXPRESSION_LENGTH,
    MAX_EXPRESSION_DEPTH,
    parseExpression,
    checkExpression,
    isTruthy,
    compactJson,
    toText,
    evaluate,
    parseTemplate,
    checkTemplate,
    renderTemplate,
    renderConfig,
    renderCommandTemplate,
} from '@qodalis/cli-server-abstractions';
export type { FlowExpressionErrorCode, FlowExpressionNode, FlowEvalOptions, FlowTemplatePart, FlowTemplate } from '@qodalis/cli-server-abstractions';
