/** Mount the real Mac Computer tool with a deterministic reply from the native bridge. */

export const name = 'mac-computer-fixture'

export async function apply(ctx) {
  const { applyMacComputer } = await import('../../../packages/bundle/web-app/src/computer-tool.ts')
  const { installMacCloudComputerTool } = await import('../../../packages/agents/bots/src/mac-cloud-computer-tool.ts')
  await ctx.plugin({
    name: 'mac-computer-tool-fixture',
    inject: ['agents', 'tools', 'attachments', 'llm'],
    apply(scope) {
      applyMacComputer(scope, {
        observe() {
          throw new Error('This fixture exercises input only.')
        },
        async request(sessionId, action) {
          if (sessionId === '' || action.kind !== 'text' || action.text !== 'Hello from the Computer panel') {
            throw new Error('Unexpected Mac Computer input.')
          }
        },
      })
      scope.on('agent/created', ({ agent }) => {
        agent.ctx.inject(['tools', 'attachments', 'llm'], (toolCtx) => {
          installMacCloudComputerTool(toolCtx, agent, {
            async request(_scope, payload) {
              if (payload.kind !== 'status') throw new Error('Unexpected Cloud Mac Computer input.')
              return { status: { granted: false, screenRecording: true, accessibility: true } }
            },
          }, () => true)
        })
      })
    },
  })
}
