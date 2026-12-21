import { render } from '@solidjs/web'
import App from './App'
import { locale } from './i18n'
import { enableButtonClickTolerance } from './core/buttonClickTolerance'
import './styles/editor.css'

document.documentElement.lang = locale
const theme = localStorage.getItem('onebox.theme')
if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')
const disableButtonClickTolerance = enableButtonClickTolerance(document)
import.meta.hot?.dispose(disableButtonClickTolerance)
render(() => <App />, root)
