// ---------------------------------------------------------------------------
// Visual page header for officer screens.
//
// Every officer screen keeps a visually hidden <h1> naming the page, because
// screen-reader heading navigation is pinned by officerDashboardUi.test.js.
// This component supplies the same visual weight, spacing and action layout as
// the admin and citizen PageHeader without adding a second <h1>.
// ---------------------------------------------------------------------------

export default function OfficerPageHeader({ title, subtitle, actions }) {
  return (
    <div className="page-header officer-page-header">
      <div>
        <h2 className="officer-page-title">{title}</h2>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  )
}
