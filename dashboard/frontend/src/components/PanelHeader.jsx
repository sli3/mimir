/** Render a sans card title with an optional domain colour. */
export default function PanelHeader({ title, colour }) {
  return (
    <div className="gc-card-header">
      <span className="gc-card-title" style={colour ? { color: colour } : undefined}>
        {title}
      </span>
    </div>
  )
}
