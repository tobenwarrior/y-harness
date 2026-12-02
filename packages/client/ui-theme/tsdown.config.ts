import { clientBundle } from '../tsdown.client.ts'

export default clientBundle(
  '@yharness/client-ui-theme',
  ['lib/types/index.js'],
  {
    lib: {
      copy: [{
        from: 'src/styles/{brand-font.css,ui-font.css,*.woff2,*-OFL.txt}',
        to: 'lib/styles',
      }],
    },
  },
)
