import { useEffect, type ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router-dom'
import { Shell } from './components/Shell'
import { PageLoader } from './components/ui'
import { useAuth } from './context/AuthContext'
import AccountPage from './pages/AccountPage'
import AdminPage from './pages/AdminPage'
import AiPage from './pages/AiPage'
import AlbumDetailPage from './pages/AlbumDetailPage'
import DeviceDetailPage from './pages/DeviceDetailPage'
import DevicesPage from './pages/DevicesPage'
import GalleryPage from './pages/GalleryPage'
import GuestUploadPage from './pages/GuestUploadPage'
import HomePage from './pages/HomePage'
import LoginPage from './pages/LoginPage'
import NotFoundPage from './pages/NotFoundPage'
import PairPage from './pages/PairPage'
import PublicDevicePage from './pages/PublicDevicePage'
import RegisterPage from './pages/RegisterPage'
import SetupPage from './pages/SetupPage'

/** Backward-compatible redirect: photo creation now lives directly inside Gallery. */
function StudioRedirect() {
  const [params] = useSearchParams()
  const asset = params.get('asset')
  if (asset) return <Navigate to={`/gallery?edit=${encodeURIComponent(asset)}`} replace />
  return <Navigate to="/gallery?create=note" replace />
}

/** Albums now live inside the unified gallery hub. */
function AlbumsRedirect() {
  const [params] = useSearchParams()
  const tab = params.get('tab')
  return <Navigate to={tab === 'public' ? '/gallery?view=public' : '/gallery?view=albums'} replace />
}

/** Bounce unauthenticated visitors to the login page, preserving the intended destination. */
function RequireAuth({ children }: { children: ReactNode }) {
  const { user, booting } = useAuth()
  const location = useLocation()
  if (booting) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas">
        <PageLoader label="正在确认登录状态…" />
      </div>
    )
  }
  if (!user) {
    const next = encodeURIComponent(location.pathname + location.search)
    return <Navigate to={`/login?next=${next}`} replace />
  }
  return <>{children}</>
}

/** Scroll to the top whenever the route path changes (tab changes keep their position). */
function ScrollToTop() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' })
  }, [pathname])
  return null
}

export default function App() {
  return (
    <>
      <ScrollToTop />
      <Routes>
        {/* Standalone auth + public pages: no app shell, no login required. */}
        <Route path="/login" element={<LoginPage />} />
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/f/:token" element={<GuestUploadPage />} />
        <Route path="/d/:token" element={<PublicDevicePage />} />

        {/* Authenticated application shell. */}
        <Route
          element={
            <RequireAuth>
              <Shell />
            </RequireAuth>
          }
        >
          <Route path="/" element={<HomePage />} />
          <Route path="/gallery" element={<GalleryPage />} />
          <Route path="/albums" element={<AlbumsRedirect />} />
          <Route path="/albums/:id" element={<AlbumDetailPage />} />
          <Route path="/queues" element={<Navigate to="/devices" replace />} />
          <Route path="/studio" element={<StudioRedirect />} />
          <Route path="/devices" element={<DevicesPage />} />
          <Route path="/devices/:id" element={<DeviceDetailPage />} />
          <Route path="/pair" element={<PairPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/ai" element={<AiPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </>
  )
}
