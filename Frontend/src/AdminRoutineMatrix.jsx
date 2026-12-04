import { ACADEMIC_DAYS, TIME_SLOTS, parseTimeSlotStart } from './routineParser';

/**
 * Renders an Excel-style weekly timetable matrix strictly for the Admin Dashboard.
 * Columns: TIME & DATE + sorted time slots.
 * Rows: Saturday through Thursday, with white off-days and alternating peach/sage rows.
 */
function MatrixTable({ entries, title, isFacultyView = false }) {
  // Include standard TIME_SLOTS plus any custom slot present in entries, sorted chronologically
  const extraSlots = entries
    .map((e) => e.time)
    .filter((t) => t && !TIME_SLOTS.includes(t));
  const allSlots = Array.from(new Set([...TIME_SLOTS, ...extraSlots])).sort(
    (a, b) => parseTimeSlotStart(a) - parseTimeSlotStart(b)
  );

  return (
    <div className="admin-matrix-card">
      {title && <div className="admin-matrix-section-bar">{title}</div>}
      <div className="routine-table-wrapper">
        <table className="admin-matrix-table">
          <thead>
            <tr>
              <th className="admin-matrix-corner">TIME &amp; DATE</th>
              {allSlots.map((slot) => (
                <th key={slot} className="admin-matrix-slot-th">
                  {slot}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ACADEMIC_DAYS.map((dayName, dayIdx) => {
              const dayEntries = entries.filter(
                (item) => (item.day || '').toLowerCase() === dayName.toLowerCase()
              );

              if (dayEntries.length === 0) {
                return (
                  <tr key={dayName} className="admin-matrix-row admin-matrix-row-off">
                    <th scope="row" className="admin-matrix-day-cell">
                      {dayName.toUpperCase()}
                    </th>
                    <td colSpan={allSlots.length} className="admin-matrix-off-cell">
                      X
                    </td>
                  </tr>
                );
              }

              const rowToneClass =
                dayIdx % 2 === 0 ? 'admin-matrix-row-peach' : 'admin-matrix-row-sage';

              return (
                <tr key={dayName} className={`admin-matrix-row ${rowToneClass}`}>
                  <th scope="row" className="admin-matrix-day-cell">
                    {dayName.toUpperCase()}
                  </th>
                  {allSlots.map((slot) => {
                    const slotClasses = dayEntries.filter((e) => e.time === slot);

                    if (slotClasses.length === 0) {
                      return (
                        <td key={slot} className="admin-matrix-cell admin-matrix-cell-empty">
                          <div className="admin-matrix-x">X</div>
                        </td>
                      );
                    }

                    return (
                      <td key={slot} className="admin-matrix-cell">
                        <div className="admin-matrix-stack">
                          {slotClasses.map((cls, idx) => {
                            const hasGroup = cls.section && cls.section.includes('-');
                            const rawGroup = hasGroup ? cls.section.split('-')[1].trim() : '';
                            const groupSuffix =
                              rawGroup === 'I'
                                ? ' [Gr-I]'
                                : rawGroup === 'II'
                                ? ' [Gr-II]'
                                : hasGroup
                                ? ` [${rawGroup}]`
                                : '';

                            const leftMeta = isFacultyView
                              ? `Sec ${cls.section}`
                              : cls.faculty || 'TBA';
                            const isLabEntry = Boolean(cls.isLab || hasGroup);

                            return (
                              <div key={cls._id || idx} className="admin-matrix-class">
                                <div className="admin-matrix-course">
                                  <span>{cls.course}</span>
                                  {!isFacultyView && groupSuffix && (
                                    <span className="admin-matrix-group">{groupSuffix}</span>
                                  )}
                                  <span className={`admin-matrix-type ${isLabEntry ? 'is-lab' : 'is-theory'}`}>
                                    {isLabEntry ? '(Lab)' : '(Theory)'}
                                  </span>
                                </div>
                                <div className="admin-matrix-meta-row">
                                  <div
                                    className="admin-matrix-meta-left"
                                    title={cls.facultyName || leftMeta}
                                  >
                                    {leftMeta}
                                  </div>
                                  <div className="admin-matrix-meta-right">
                                    {cls.room || 'TBA'}
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function AdminRoutineMatrix({
  entries,
  sections = null,
  isFacultyView = false,
  matchesSectionFn
}) {
  // Multi-section stacked view ("All Sections")
  if (Array.isArray(sections) && sections.length > 0) {
    return (
      <div className="admin-matrix-sections">
        {sections.map((sec) => {
          const secEntries = entries.filter((r) => matchesSectionFn(r.section, sec));
          if (secEntries.length === 0) return null;
          return (
            <MatrixTable
              key={sec}
              entries={secEntries}
              title={`Section ${sec}`}
              isFacultyView={false}
            />
          );
        })}
      </div>
    );
  }

  return <MatrixTable entries={entries} isFacultyView={isFacultyView} />;
}
