// Bundled by the model picker tests: renders ModelSelect to a string.
import { renderToStaticMarkup } from 'react-dom/server'
import { ModelSelect } from '../src/renderer/src/components/ModelSelect'

export const picker = (vendor: string, value: string): string =>
  renderToStaticMarkup(<ModelSelect vendor={vendor} value={value} onChange={() => {}} />)
