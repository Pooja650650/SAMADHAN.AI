import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import RequireAuth from './auth/RequireAuth'
import Layout from './components/Layout'
import { AuthProvider } from './context/AuthContext'
import { GrievanceProvider } from './context/GrievanceContext'
import Dashboard from './pages/Dashboard'
import Grievances from './pages/Grievances'
import GrievanceDetail from './pages/GrievanceDetail'
import NewGrievance from './pages/NewGrievance'
import Agents from './pages/Agents'
import Analytics from './pages/Analytics'
import ReviewQueue from './pages/ReviewQueue'
import Login from './pages/auth/Login'
import Register from './pages/auth/Register'
import UserLayout from './user/UserLayout'
import UserDashboard from './user/UserDashboard'
import MyComplaints from './user/MyComplaints'
import UserComplaintDetail from './user/UserComplaintDetail'
import UserNewComplaint from './user/UserNewComplaint'
import UserAssistant from './user/UserAssistant'
import UserNotifications from './user/UserNotifications'
import UserProfile from './user/UserProfile'

export default function App() {
  return (
    <AuthProvider>
      <GrievanceProvider>
        <BrowserRouter>
          <Routes>
            <Route path="login" element={<Login />} />
            <Route path="register" element={<Register />} />

            {/* Citizen portal — citizens can only reach their own complaints. */}
            <Route path="user" element={<RequireAuth role="citizen" />}>
              <Route element={<UserLayout />}>
                <Route index element={<UserDashboard />} />
                <Route path="complaints" element={<MyComplaints />} />
                <Route path="complaints/:id" element={<UserComplaintDetail />} />
                <Route path="new" element={<UserNewComplaint />} />
                <Route path="assistant" element={<UserAssistant />} />
                <Route path="notifications" element={<UserNotifications />} />
                <Route path="profile" element={<UserProfile />} />
              </Route>
            </Route>

            {/* Existing admin dashboard — unchanged, now behind an admin session. */}
            <Route element={<RequireAuth role="admin" />}>
              <Route element={<Layout />}>
                <Route index element={<Dashboard />} />
                <Route path="grievances" element={<Grievances />} />
                <Route path="grievances/new" element={<NewGrievance />} />
                <Route path="grievances/:id" element={<GrievanceDetail />} />
                <Route path="review-queue" element={<ReviewQueue />} />
                <Route path="agents" element={<Agents />} />
                <Route path="analytics" element={<Analytics />} />
              </Route>
            </Route>

            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </BrowserRouter>
      </GrievanceProvider>
    </AuthProvider>
  )
}
