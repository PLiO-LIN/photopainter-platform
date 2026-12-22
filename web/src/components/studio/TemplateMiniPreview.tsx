import { cx } from '../../lib/format'

/**
 * Crisp miniature SVG schematic of each E6 template layout so users can pick
 * templates visually before triggering a full server-side E6 render.
 */
export function TemplateMiniPreview({
  layoutIcon,
  accent = '#ae392d',
  selected = false,
  className,
}: {
  layoutIcon?: string
  accent?: string
  selected?: boolean
  className?: string
}) {
  const paper = '#f2eee4'
  const ink = '#1d1d1b'
  const photo = '#c8d6dc'
  const photoDeep = '#8ca6b8'
  const muted = '#9a978f'
  const yellow = '#e8c53a'
  const blue = '#2e5a8d'

  return (
    <div
      className={cx(
        'relative overflow-hidden rounded-[14px] transition-transform duration-200',
        selected ? 'ring-2 ring-ink shadow-soft' : 'ring-1 ring-black/[0.06]',
        className,
      )}
      style={{ aspectRatio: '5 / 3', backgroundColor: paper }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 100 60" className="h-full w-full">
        {layoutIcon === 'gallery' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="8" y="5" width="84" height="39" fill={photo} stroke={ink} strokeWidth="0.6" />
            <circle cx="34" cy="20" r="5" fill={photoDeep} opacity="0.65" />
            <path d="M12 43 L34 26 L52 38 L66 28 L88 43 Z" fill={photoDeep} opacity="0.7" />
            <line x1="8" y1="47.5" x2="92" y2="47.5" stroke={ink} strokeWidth="0.4" opacity="0.45" />
            <rect x="8" y="50" width="24" height="2.4" rx="1" fill={ink} />
            <rect x="8" y="54" width="38" height="1.5" rx="0.7" fill={muted} />
            <rect x="78" y="50" width="14" height="2.2" rx="1" fill={accent} />
          </>
        )}

        {layoutIcon === 'editorial' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="4" y="4" width="58" height="52" fill={photo} />
            <path d="M4 56 L26 30 L42 42 L62 24 L62 56 Z" fill={photoDeep} opacity="0.75" />
            <rect x="67" y="7" width="14" height="1.6" rx="0.8" fill={accent} />
            <rect x="86" y="7" width="9" height="1.6" rx="0.8" fill={muted} />
            <line x1="67" y1="11" x2="95" y2="11" stroke={ink} strokeWidth="0.5" />
            <rect x="67" y="16" width="25" height="3.2" rx="1" fill={ink} />
            <rect x="67" y="21" width="18" height="3" rx="1" fill={ink} />
            <rect x="67" y="28" width="27" height="1.5" rx="0.7" fill={muted} />
            <rect x="67" y="31.5" width="24" height="1.5" rx="0.7" fill={muted} />
            <rect x="67" y="35" width="20" height="1.5" rx="0.7" fill={muted} />
            <rect x="67" y="52" width="18" height="1.4" rx="0.7" fill={muted} />
          </>
        )}

        {layoutIcon === 'scroll' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="6" y="6" width="60" height="48" fill={photo} stroke={ink} strokeWidth="0.5" />
            <path d="M6 54 Q28 32 44 40 T66 34 L66 54 Z" fill={photoDeep} opacity="0.75" />
            <line x1="72" y1="9" x2="72" y2="51" stroke={ink} strokeWidth="0.4" opacity="0.4" />
            <rect x="86" y="10" width="2.4" height="24" rx="1" fill={ink} />
            <rect x="80" y="12" width="2.2" height="20" rx="1" fill={ink} />
            <rect x="75" y="16" width="1.6" height="15" rx="0.8" fill={muted} />
            <rect x="76" y="42" width="8" height="8" rx="1" fill={accent} />
            <rect x="78" y="44" width="4" height="4" fill="none" stroke={paper} strokeWidth="0.7" />
          </>
        )}

        {layoutIcon === 'cinema' && (
          <>
            <rect width="100" height="60" fill={ink} />
            <rect x="0" y="9" width="100" height="39" fill={photo} />
            <path d="M0 48 L30 28 L55 38 L76 22 L100 36 L100 48 Z" fill={photoDeep} opacity="0.8" />
            <rect x="80" y="3.2" width="14" height="1.6" rx="0.8" fill={yellow} />
            <rect x="26" y="51" width="48" height="2.4" rx="1" fill={paper} />
            <rect x="34" y="55" width="32" height="1.4" rx="0.7" fill={yellow} />
          </>
        )}

        {layoutIcon === 'film' && (
          <>
            <rect width="100" height="60" fill={ink} />
            {[6, 16, 26, 36, 46, 56, 66, 76, 86].map((x) => (
              <g key={x}>
                <rect x={x} y="2" width="5" height="3" rx="0.7" fill={paper} opacity="0.9" />
                <rect x={x} y="55" width="5" height="3" rx="0.7" fill={paper} opacity="0.9" />
              </g>
            ))}
            <rect x="10" y="9" width="80" height="37" fill={photo} />
            <path d="M10 46 L38 25 L62 38 L90 20 L90 46 Z" fill={photoDeep} opacity="0.75" />
            <rect x="10" y="6.2" width="24" height="1.4" rx="0.7" fill={yellow} />
            <rect x="10" y="49" width="28" height="2" rx="0.8" fill={paper} />
            <rect x="68" y="49.2" width="22" height="1.6" rx="0.8" fill={yellow} />
          </>
        )}

        {layoutIcon === 'postcard' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="3" y="3" width="94" height="54" fill="none" stroke={ink} strokeWidth="0.5" opacity="0.5" />
            <rect x="6" y="7" width="48" height="46" fill={photo} />
            <path d="M6 53 L24 30 L38 40 L54 25 L54 53 Z" fill={photoDeep} opacity="0.75" />
            <line x1="58" y1="8" x2="58" y2="52" stroke={ink} strokeWidth="0.4" opacity="0.4" />
            <circle cx="88" cy="14" r="5.5" fill="none" stroke={accent} strokeWidth="0.8" />
            <line x1="62" y1="26" x2="93" y2="26" stroke={muted} strokeWidth="0.5" />
            <line x1="62" y1="33" x2="93" y2="33" stroke={muted} strokeWidth="0.5" />
            <line x1="62" y1="40" x2="93" y2="40" stroke={muted} strokeWidth="0.5" />
            <rect x="62" y="21" width="18" height="2.4" rx="1" fill={ink} />
          </>
        )}

        {layoutIcon === 'collage' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="5" y="5" width="43" height="21" fill={photo} />
            <rect x="52" y="5" width="43" height="21" fill={photoDeep} opacity="0.6" />
            <rect x="5" y="29" width="43" height="20" fill={photoDeep} opacity="0.75" />
            <rect x="52" y="29" width="43" height="20" fill={photo} />
            <rect x="5" y="53" width="28" height="2.2" rx="1" fill={ink} />
            <rect x="77" y="53.4" width="18" height="1.5" rx="0.7" fill={accent} />
          </>
        )}

        {layoutIcon === 'calendar' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="5" y="5" width="48" height="50" fill={photo} />
            <path d="M5 55 L25 32 L40 42 L53 28 L53 55 Z" fill={photoDeep} opacity="0.75" />
            <rect x="58" y="6" width="14" height="5" rx="1" fill={ink} />
            <rect x="76" y="7.5" width="18" height="2" rx="0.8" fill={accent} />
            <line x1="58" y1="14" x2="95" y2="14" stroke={ink} strokeWidth="0.5" />
            {[0, 1, 2, 3].map((row) =>
              [0, 1, 2, 3, 4, 5, 6].map((col) => (
                <circle
                  key={`${row}-${col}`}
                  cx={60 + col * 5.4}
                  cy={20 + row * 7}
                  r={row === 1 && col === 3 ? 2.4 : 1.1}
                  fill={row === 1 && col === 3 ? accent : ink}
                  opacity={row === 1 && col === 3 ? 1 : 0.6}
                />
              )),
            )}
            <rect x="58" y="51" width="26" height="2" rx="0.8" fill={muted} />
          </>
        )}

        {layoutIcon === 'broadsheet' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="5" y="4" width="38" height="3" rx="0.8" fill={ink} />
            <rect x="78" y="4.5" width="17" height="2" rx="0.8" fill={accent} />
            <line x1="5" y1="10" x2="95" y2="10" stroke={ink} strokeWidth="1" />
            <rect x="5" y="13" width="52" height="32" fill={photo} />
            <path d="M5 45 L26 28 L42 36 L57 24 L57 45 Z" fill={photoDeep} opacity="0.75" />
            <line x1="61" y1="13" x2="61" y2="55" stroke={ink} strokeWidth="0.5" />
            <circle cx="70" cy="20" r="4" fill={yellow} />
            <rect x="78" y="17" width="16" height="4" rx="1" fill={ink} />
            <rect x="65" y="29" width="29" height="1.6" rx="0.7" fill={muted} />
            <rect x="65" y="33" width="25" height="1.6" rx="0.7" fill={muted} />
            <rect x="65" y="40" width="29" height="10" rx="2" fill={blue} opacity="0.2" />
            <rect x="5" y="49" width="44" height="2.4" rx="1" fill={ink} />
            <rect x="5" y="53" width="50" height="1.5" rx="0.7" fill={muted} />
          </>
        )}

        {layoutIcon === 'bauhaus' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="0" y="0" width="42" height="60" fill={blue} />
            <circle cx="14" cy="14" r="6" fill={yellow} />
            <rect x="8" y="25" width="22" height="12" rx="2" fill={paper} />
            <rect x="8" y="42" width="26" height="2.5" rx="1" fill={paper} />
            <rect x="8" y="47" width="20" height="1.6" rx="0.7" fill={yellow} />
            <rect x="46" y="5" width="49" height="50" fill={photo} />
            <path d="M46 55 L68 32 L82 40 L95 26 L95 55 Z" fill={photoDeep} opacity="0.75" />
          </>
        )}

        {layoutIcon === 'weather' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="5" y="5" width="42" height="50" rx="3" fill={blue} opacity="0.16" />
            <circle cx="17" cy="18" r="5.5" fill={yellow} />
            <rect x="26" y="14" width="16" height="6" rx="1" fill={ink} />
            <rect x="10" y="29" width="30" height="2" rx="0.8" fill={ink} />
            <rect x="10" y="34" width="28" height="1.6" rx="0.7" fill={muted} />
            <rect x="10" y="38" width="24" height="1.6" rx="0.7" fill={muted} />
            <rect x="52" y="5" width="43" height="50" fill={photo} />
            <path d="M52 55 L72 34 L84 42 L95 30 L95 55 Z" fill={photoDeep} opacity="0.75" />
          </>
        )}

        {layoutIcon === 'vinyl' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="6" y="5" width="88" height="36" fill={photo} />
            <path d="M6 41 L32 22 L58 34 L76 18 L94 30 L94 41 Z" fill={photoDeep} opacity="0.75" />
            <circle cx="13" cy="50.5" r="5" fill={ink} />
            <circle cx="13" cy="50.5" r="1.8" fill={accent} />
            <rect x="22" y="46" width="26" height="2.4" rx="1" fill={ink} />
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => (
              <rect
                key={i}
                x={22 + i * 3.2}
                y={53 - ((i * 7) % 4)}
                width="1.6"
                height={3 + ((i * 7) % 4)}
                rx="0.8"
                fill={i < 5 ? accent : ink}
              />
            ))}
          </>
        )}

        {layoutIcon === 'pure' && (
          <>
            <rect width="100" height="60" fill={photo} />
            <circle cx="32" cy="20" r="7" fill={paper} opacity="0.65" />
            <path d="M0 60 L28 32 L52 46 L76 24 L100 44 L100 60 Z" fill={photoDeep} opacity="0.82" />
            <rect x="74" y="53" width="20" height="2" rx="1" fill={paper} opacity="0.9" />
          </>
        )}

        {layoutIcon === 'note' && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="5" y="5" width="90" height="50" fill="none" stroke={ink} strokeWidth="0.6" />
            <rect x="11" y="10" width="24" height="2" rx="0.8" fill={accent} />
            <line x1="11" y1="15" x2="89" y2="15" stroke={ink} strokeWidth="0.4" opacity="0.4" />
            <rect x="11" y="20" width="42" height="3.8" rx="1" fill={ink} />
            <rect x="11" y="28" width="76" height="2" rx="0.8" fill={muted} />
            <rect x="11" y="33" width="68" height="2" rx="0.8" fill={muted} />
            <rect x="11" y="38" width="54" height="2" rx="0.8" fill={muted} />
            <rect x="69" y="47" width="20" height="2" rx="0.8" fill={ink} />
          </>
        )}

        {!layoutIcon && (
          <>
            <rect width="100" height="60" fill={paper} />
            <rect x="8" y="8" width="84" height="44" fill={photo} />
          </>
        )}
      </svg>
    </div>
  )
}
