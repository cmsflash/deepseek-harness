// Entry point: service worker + render. The app itself is in app.tsx (testable with injected deps).
import { render } from 'preact'
import { App } from './app'
import { browserDeps } from './browser'
import './style.css'

if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('/sw.js').catch(() => {})
render(<App deps={browserDeps()} />, document.getElementById('app')!)
