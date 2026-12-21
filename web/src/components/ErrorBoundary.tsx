import { Component, type ErrorInfo, type ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from './ui'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Last-resort boundary so an unexpected render error never leaves a blank page. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep the technical detail in the console for developers; show friendly copy in the UI.
    console.error('PhotoPainter UI error', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-dvh items-center justify-center bg-canvas p-6">
          <div className="relative w-full max-w-[480px] overflow-hidden rounded-card-lg bg-surface p-8 text-center shadow-soft">
            <div className="glow-soft absolute -top-24 left-1/2 h-64 w-[420px] -translate-x-1/2" aria-hidden="true" />
            <h1 className="relative text-[24px] leading-8 font-[380] text-ink">界面遇到了一点问题</h1>
            <p className="relative mt-2 text-[14px] leading-6 text-muted">你的照片和设备没有受到影响。刷新页面即可重新加载。</p>
            <p className="relative mt-2 font-mono text-[11px] break-words text-quiet">{this.state.error.message}</p>
            <div className="relative mt-6 flex justify-center">
              <Button variant="primary" onClick={() => window.location.reload()}>
                <RefreshCw className="size-4" aria-hidden="true" />
                刷新页面
              </Button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
