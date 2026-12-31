import { Component } from 'react'
import { TriangleAlert } from 'lucide-react'

// ---------------------------------------------------------------------------
// ONE BROKEN PANEL MUST NOT BLANK THE WHOLE APPLICATION.
//
// WHY THIS EXISTS. Every panel in this project already owns its own loading,
// empty and failure states - but only for ASYNC failures, the ones that arrive
// as a rejected promise and are caught. A failure while RENDERING is a
// different thing entirely: React has no handler for it, so it unmounts the
// entire tree from the root, and what an officer sees is a white page with no
// message, no reference number and nothing to click.
//
// That is the worst possible failure mode for this application. A screen that
// says "this one panel could not be displayed" leaves the officer with the
// case, its deadline, its photographs and every other panel; a white page
// leaves them with nothing and tells them nothing.
//
// IT REPORTS, IT DOES NOT SWALLOW. The error is written to the console
// unchanged, with the panel's name, so the cause stays as findable as it was
// before - and the message is shown on screen too, because an officer who can
// read "X is not a function" can tell somebody what broke. Nothing here
// retries, hides or guesses: a render that failed once with the same props
// will fail again, so a retry button would be a lie.
//
// A CLASS COMPONENT ON PURPOSE. getDerivedStateFromError and componentDidCatch
// have no hook equivalent; React has no function-component error boundary.
// ---------------------------------------------------------------------------

export default class PanelBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    // Unchanged, and never summarised: the stack is the useful part.
    console.error(`[panel] ${this.props.label ?? 'A panel'} failed to render`, error, info)
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div className="empty-state empty-state-error" role="alert">
        <p>
          <TriangleAlert size={14} aria-hidden="true" />{' '}
          {this.props.label ?? 'This panel'} could not be displayed. The rest of this case is
          unaffected.
        </p>
        {/*
          THE REAL MESSAGE, NOT A FRIENDLY SUBSTITUTE. This is an internal
          staff screen, and the person reading it is the person who will report
          the fault. A generic "something went wrong" would cost them the one
          piece of information worth having.
        */}
        <p className="muted-text">{String(error?.message ?? error)}</p>
      </div>
    )
  }
}
