import { lazy, Suspense, useEffect, type ReactNode } from 'react'
import { Navigate, Route, Routes, useLocation, useSearchParams } from 'react-router-dom'
import { Shell } from './components/Shell'
import { PageLoader } from './components/ui'
import { useAuth } from './context/AuthContext'
import LoginPage from './pages/LoginPage'

// Keep the sign-in screen small and load each feature on first visit. This
// avoids shipping the gallery/device/admin screens and their SVG icon sets in
// the entry chunk for every standalone or public page.
const AccountPage = lazy(() => import('./pages/AccountPage'))
const AdminPage = lazy(() => import('./pages/AdminPage'))
const AiPage = lazy(() => import('./pages/AiPage'))
const AlbumDetailPage = lazy(() => import('./pages/AlbumDetailPage'))
const DeviceDetailPage = lazy(() => import('./pages/DeviceDetailPage'))
const DevicesPage = lazy(() => import('./pages/DevicesPage'))
const GalleryPage = lazy(() => import('./pages/GalleryPage'))
const GuestUploadPage = lazy(() => import('./pages/GuestUploadPage'))
const HomePage = lazy(() => import('./pages/HomePage'))
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'))
const PairPage = lazy(() => import('./pages/PairPage'))
const PublicDevicePage = lazy(() => import('./pages/PublicDevicePage'))
const RegisterPage = lazy(() => import('./pages/RegisterPage'))
const SetupPage = lazy(() => import('./pages/SetupPage'))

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
      <Suspense
        fallback={
          <div className="flex min-h-dvh items-center justify-center bg-canvas">
            <PageLoader label="正在加载页面…" />
          </div>
        }
      >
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
          <Route path="/studio" element={<Navigate to="/gallery" replace />} />
          <Route path="/devices" element={<DevicesPage />} />
          <Route path="/devices/:id" element={<DeviceDetailPage />} />
          <Route path="/pair" element={<PairPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/ai" element={<AiPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
      </Suspense>
    </>
  )
}
