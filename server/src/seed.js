import { grievances as seedGrievances } from '../../shared/seedGrievances.js'
import { countGrievances, createGrievance } from './repository.js'

// The database starts empty. On first boot we copy the demo grievances from
// shared/seedGrievances.js so the dashboard is populated immediately.
// Delete server/data/samadhan.db to start from a clean copy again.
export function seedDatabase() {
  if (countGrievances() > 0) return 0

  for (const grievance of seedGrievances) {
    createGrievance({
      ...grievance,
      email: grievance.email ?? null,
      phone: grievance.phone ?? null,
      tags: grievance.tags ?? [],
    })
  }

  return seedGrievances.length
}
