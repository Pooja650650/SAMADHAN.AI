import { Check, Circle } from 'lucide-react'
import { getPasswordRequirements } from '../utils/passwordValidation'

const requirementKeys = [
  ['length', 'auth.passwordRequirement.length'],
  ['uppercase', 'auth.passwordRequirement.uppercase'],
  ['lowercase', 'auth.passwordRequirement.lowercase'],
  ['number', 'auth.passwordRequirement.number'],
  ['special', 'auth.passwordRequirement.special'],
]

export default function PasswordRequirements({ password, t, id }) {
  const requirements = getPasswordRequirements(password)

  return (
    <ul
      id={id}
      className="password-requirements"
      aria-label={t('auth.passwordRequirements')}
    >
      {requirementKeys.map(([key, labelKey]) => {
        const satisfied = requirements[key]
        return (
          <li key={key} data-satisfied={satisfied}>
            {satisfied ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Circle size={14} aria-hidden="true" />
            )}
            <span>{t(labelKey)}</span>
          </li>
        )
      })}
    </ul>
  )
}
