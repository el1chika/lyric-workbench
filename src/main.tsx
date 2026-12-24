import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './paper.css'
import './components/assign-history.css'

const root = document.getElementById('root')!
const standalone = window.matchMedia('(display-mode: standalone)').matches
const legacyStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true
document.documentElement.classList.toggle('standalone-webapp', standalone || legacyStandalone)

const viewport = window.visualViewport
if (viewport && window.matchMedia('(pointer: coarse)').matches) {
  // The keyboard can shrink the visible area without resizing the layout viewport.
  const fitEntryScreens = () => {
    if (viewport.scale === 1 && viewport.height < root.clientHeight - 1) {
      root.style.setProperty('--entry-viewport-height', `${viewport.height}px`)
    } else {
      root.style.removeProperty('--entry-viewport-height')
    }
  }
  viewport.addEventListener('resize', fitEntryScreens)
  fitEntryScreens()
}

createRoot(root).render(<App />)
