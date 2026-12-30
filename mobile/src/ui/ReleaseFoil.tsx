import { useId } from 'react'
import Svg, { Circle, Defs, Ellipse, LinearGradient, Path, Rect, Stop } from 'react-native-svg'
import { FOIL, releaseFoil } from '../../../ds-bot/src/shared/release-foil.js'

export function ReleaseFoil({ preview }: { preview: string }) {
  const id = useId().replace(/[^a-z0-9]/gi, '')
  const { colors, waves, stars } = releaseFoil(preview)
  return (
    <Svg width="100%" height={112} viewBox="0 0 400 180" preserveAspectRatio="xMidYMid slice" accessible={false}>
      <Defs>
        <LinearGradient id={id + 'sky'} x2="10%" y2="100%">
          {colors.map((color, i) => <Stop key={color} offset={i / (colors.length - 1)} stopColor={color} />)}
        </LinearGradient>
        <LinearGradient id={id + 'foil'} x2="100%" y2="20%">
          {FOIL.spectrum.map((color, i) => <Stop key={color} offset={i / (FOIL.spectrum.length - 1)} stopColor={color} />)}
        </LinearGradient>
      </Defs>
      <Rect width="400" height="180" fill={`url(#${id}sky)`} />
      <Path d={stars} fill={FOIL.glint} />
      <Circle cx="200" cy="87" r="62" stroke={FOIL.gold[2]} fill="none" />
      <Ellipse cx="200" cy="87" rx="117" ry="33" transform="rotate(-20 200 87)" stroke={FOIL.glint} fill="none" />
      <Path d="M200 28 Q205 82 251 87 Q205 92 200 146 Q195 92 149 87 Q195 82 200 28Z" fill={`url(#${id}foil)`} />
      {waves.map((d, i) => (
        <Path key={d} d={d} transform="translate(0 -42)" stroke={i % 6 ? `url(#${id}foil)` : FOIL.gold[1]} fill="none" />
      ))}
    </Svg>
  )
}
