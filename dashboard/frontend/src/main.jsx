import ReactDOM from 'react-dom/client'
import AppRouter from './AppRouter.jsx'
// Bundle the dashboard fonts for offline use before applying the theme.
import '@fontsource-variable/instrument-sans'
import '@fontsource-variable/jetbrains-mono'
import './theme/glass-cockpit.css'

const root = document.getElementById('root')

ReactDOM.createRoot(root).render(
  <AppRouter route={window.location.pathname} />
)
