import { Briefcase, ShieldCheck, Users } from 'lucide-react'

const ICONS = { users: Users, briefcase: Briefcase, shield: ShieldCheck }

/** The icon for one sign-in role (see auth/loginRoles.js). Decorative. */
export default function RoleIcon({ name, size = 28 }) {
  const Icon = ICONS[name] ?? Users
  return <Icon size={size} aria-hidden="true" />
}
