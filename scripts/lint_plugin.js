/**
 * The one lint rule Bun has no version of: ESLint's `lines-between-class-members: never`. `bun lint` loads it from
 * bunfig.toml, here and in the client. A comment counts as part of the member it touches, as it did in ESLint.
 */
const classMembersTogether = {
    meta: {
        type: "layout",
        fixable: "whitespace",
        messages: { blank: "Unexpected blank line between class members." },
        schema: [],
    },
    create(context) {
        const { sourceCode } = context;
        const comments = { includeComments: true };
        const lastAttached = (token, end) => {
            const next = sourceCode.getTokenAfter(token, comments);
            return next !== end && next.loc.start.line - token.loc.end.line <= 1 ? lastAttached(next, end) : token;
        };
        const firstAttached = (token, start) => {
            const previous = sourceCode.getTokenBefore(token, comments);
            return previous !== start && token.loc.start.line - previous.loc.end.line <= 1
                ? firstAttached(previous, start)
                : token;
        };
        return {
            ClassBody({ body }) {
                for (let i = 0; i < body.length - 1; i++) {
                    const last = sourceCode.getLastToken(body[i]);
                    const first = sourceCode.getFirstToken(body[i + 1]);
                    const before = lastAttached(last, first);
                    const after = firstAttached(first, last);
                    if (after.loc.start.line - before.loc.end.line <= 1) continue;
                    context.report({
                        node: body[i + 1],
                        messageId: "blank",
                        // A comment standing alone between two blank lines stays where its author put it.
                        fix: sourceCode.getTokensBetween(before, after, comments).length
                            ? null
                            : (fixer) => fixer.replaceTextRange([before.range[1], after.range[0]], "\n"),
                    });
                }
            },
        };
    },
};

export default {
    meta: { name: "local" },
    rules: { "class-members-together": classMembersTogether },
};
