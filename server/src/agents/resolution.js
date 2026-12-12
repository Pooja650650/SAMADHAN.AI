// Playbooks the Resolution Agent can use to draft a citizen-facing update.
// A real deployment would store these in a knowledge base or CMS.

const PLAYBOOKS = {
  Infrastructure: [
    'Inspect the reported asset and secure the area if it is unsafe.',
    'Schedule the repair with the ward maintenance crew.',
    'Share a completion photo and close the case after verification.',
  ],
  'Water Supply': [
    'Test the water quality at the reported location.',
    'Arrange a temporary tanker if supply is interrupted.',
    'Flush and disinfect the line before restoring normal supply.',
  ],
  Sanitation: [
    'Dispatch a collection or cleaning crew to the location.',
    'Clear the blockage and disinfect the surrounding area.',
    'Add the spot to the routine patrol list to prevent a repeat.',
  ],
  Electricity: [
    'Send the emergency electrical crew to isolate the hazard.',
    'Repair or replace the faulty asset after the area is secured.',
    'Log the outage cause and notify affected households.',
  ],
  'Public Safety': [
    'Assess the site with the responsible safety team.',
    'Place temporary barricades or warnings where needed.',
    'Confirm the permanent fix and close the case with a follow-up check.',
  ],
}

export function draftResolution(grievance) {
  const playbook = PLAYBOOKS[grievance.category] ?? [
    'Review the complaint with the responsible department.',
    'Agree on a fix and a timeline with the citizen.',
    'Verify the outcome before closing the case.',
  ]

  const steps = playbook.map((step, index) => `${index + 1}. ${step}`).join('\n')

  const text =
    `Dear ${grievance.citizen},\n\n` +
    `Thank you for reporting "${grievance.title}" (${grievance.id}). ` +
    `Your case is with ${grievance.department} and the target response time is ${grievance.slaHours} hours.\n\n` +
    `Planned next steps:\n${steps}\n\n` +
    `We will update you as soon as the work is verified.\n\n` +
    `— Samadhan Grievance Cell`

  return {
    text,
    event: {
      at: new Date().toISOString(),
      actor: 'Resolution Agent',
      action: 'Drafted a citizen update',
      note: `Prepared a ${grievance.category.toLowerCase()} playbook response for officer review.`,
      type: 'ai',
    },
  }
}
