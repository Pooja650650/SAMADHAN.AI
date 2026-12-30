import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import RequireAuth from './auth/RequireAuth'
import Layout from './components/Layout'
import { AuthProvider } from './context/AuthContext'
import { GrievanceProvider } from './context/GrievanceContext'
import { NotificationProvider } from './context/NotificationContext'
import { LanguageProvider } from './i18n/LanguageContext'
import Dashboard from './pages/Dashboard'
import Grievances from './pages/Grievances'
import GrievanceDetail from './pages/GrievanceDetail'
import NewGrievance from './pages/NewGrievance'
import Agents from './pages/Agents'
import Analytics from './pages/Analytics'
import ReviewQueue from './pages/ReviewQueue'
import OfficerManagement from './pages/OfficerManagement'
import PolicyVersions from './pages/PolicyVersions'
import Login from './pages/auth/Login'
import RoleSelect from './pages/auth/RoleSelect'
import Register from './pages/auth/Register'
import UserLayout from './user/UserLayout'
import UserDashboard from './user/UserDashboard'
import MyComplaints from './user/MyComplaints'
import UserComplaintDetail from './user/UserComplaintDetail'
import UserNewComplaint from './user/UserNewComplaint'
import UserAssistant from './user/UserAssistant'
import UserNotifications from './user/UserNotifications'
import UserProfile from './user/UserProfile'
import OfficerLayout from './officer/OfficerLayout'
import OfficerHome from './officer/OfficerHome'
import OfficerDuplicates from './officer/OfficerDuplicates'
import OfficerComplaints from './officer/OfficerComplaints'
import OfficerAssistant from './officer/OfficerAssistant'
import OfficerInsights from './officer/OfficerInsights'
import OfficerProfile from './officer/OfficerProfile'
import OfficerProposals from './officer/OfficerProposals'
import OfficerTasks from './officer/OfficerTasks'

export default function App() {
  return (
    <LanguageProvider>
    <AuthProvider>
      <NotificationProvider>
      <GrievanceProvider>
        <BrowserRouter>
          <Routes>
            {/* Sign-in is two steps: choose how to enter (/login), then that
                entry's form (/login/citizen | officer | admin). The choice is a
                UI entry point only - the server decides the role. */}
            <Route path="login" element={<RoleSelect />} />
            <Route path="login/:role" element={<Login />} />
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

            {/*
              Officer area - Stage 2B-3. The ONLY surface where a duplicate
              decision can be made, and the only non-citizen area an officer
              may enter. Declared BEFORE the admin subtree, which is pathless
              and would otherwise swallow nothing here but is easier to reason
              about in this order. Officers never reach the admin dashboard:
              its pages call admin-only APIs and would be a wall of 403s.
            */}
            <Route path="officer" element={<RequireAuth role="officer" />}>
              {/* One sidebar/header shell for every officer screen, including
                  their loading and error states. */}
              <Route element={<OfficerLayout />}>
                <Route index element={<OfficerHome />} />
                {/*
                  The officer's own department case list. Behind the same
                  RequireAuth role="officer" as every other officer route, and
                  scoped again on the server from the session - the route being
                  reachable is not what decides what it returns.
                */}
                <Route path="complaints" element={<OfficerComplaints />} />
                <Route path="grievances/:id" element={<OfficerDuplicates />} />
                {/*
                  M2-T1 and M3-T2. Approving a drafted resolution is the only
                  place in the whole system where a case can be closed, and it
                  is an HTTP call that no trace can show - so this screen is the
                  only place a human decision is visible at all.
                */}
                {/*
                  The copilot. Inside the officer subtree, so RequireAuth
                  rejects a citizen or an admin, and /api/officer-chat is
                  mounted behind requireRole('officer') independently.
                */}
                <Route path="assistant" element={<OfficerAssistant />} />
                <Route path="proposals" element={<OfficerProposals />} />
            {/*
              Linked department tasks (extension 03). Inside the officer
              subtree, so RequireAuth role="officer" rejects a citizen or an
              admin here - and /api/my-department is mounted behind
              requireRole('officer') independently, with the department of
              each individual task re-checked from the database on every
              write. The route is the convenience; the server is the rule.
            */}
            <Route path="tasks" element={<OfficerTasks />} />
                <Route path="insights" element={<OfficerInsights />} />
                {/*
                  The officer's own account. Built on PATCH /api/auth/profile and
                  PATCH /api/auth/password, which already exist and are already
                  authorised for any signed-in user - no new route and no widened
                  scope. Inside the officer subtree like the rest.
                */}
                <Route path="profile" element={<OfficerProfile />} />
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
                {/*
                  Officer accounts. Inside the admin subtree, so RequireAuth
                  already rejects an officer or a citizen here - and the API it
                  calls is mounted behind requireAdmin, so the server refuses
                  them a second time regardless of what this guard does.
                */}
                <Route path="officers" element={<OfficerManagement />} />
                {/*
                  Live policy versions. Inside the admin subtree for the same
                  reason officer accounts are: /api/policy is mounted behind
                  requireAdmin, so an officer or a citizen reaching this path
                  would be refused by the server regardless of this guard.
                */}
                <Route path="policy" element={<PolicyVersions />} />
                <Route path="agents" element={<Agents />} />
                <Route path="analytics" element={<Analytics />} />
              </Route>
            </Route>

            <Route path="*" element={<Navigate to="/login" replace />} />
          </Routes>
        </BrowserRouter>
      </GrievanceProvider>
      </NotificationProvider>
    </AuthProvider>
    </LanguageProvider>
  )
}
