import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Modal } from '../components/ui'

export interface ConfirmOptions {
  title: string
  message?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'danger' | 'default'
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>

const ConfirmContext = createContext<ConfirmFn>(() => Promise.resolve(false))

interface PendingConfirm {
  options: ConfirmOptions
  resolve: (value: boolean) => void
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const pendingRef = useRef<PendingConfirm | null>(null)

  useEffect(() => {
    pendingRef.current = pending
  }, [pending])

  const confirm = useCallback<ConfirmFn>((options) => {
    return new Promise<boolean>((resolve) => {
      setPending({ options, resolve })
    })
  }, [])

  const settle = useCallback((value: boolean) => {
    const current = pendingRef.current
    if (current) current.resolve(value)
    setPending(null)
  }, [])

  const api = useMemo(() => confirm, [confirm])
  const options = pending?.options
  const danger = options?.tone === 'danger'

  return (
    <ConfirmContext.Provider value={api}>
      {children}
      <Modal
        open={!!pending}
        onClose={() => settle(false)}
        title={options?.title || ''}
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => settle(false)} data-autofocus={danger ? true : undefined}>
              {options?.cancelLabel || '取消'}
            </Button>
            <Button
              variant={danger ? 'danger' : 'primary'}
              onClick={() => settle(true)}
              data-autofocus={danger ? undefined : true}
            >
              {options?.confirmLabel || '确认'}
            </Button>
          </>
        }
      >
        <div className="text-[14px] leading-6 text-muted text-pretty">{options?.message || '确认执行此操作吗？'}</div>
      </Modal>
    </ConfirmContext.Provider>
  )
}

export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext)
}
