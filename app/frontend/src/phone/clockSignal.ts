// formatPhoneTime renders the selected zone as two 24-hour fields in all three locales.
export function clockSignal(time: string) {
  const [hour, minute] = time.split(':').map(Number);
  const minuteAngle = minute * 6;
  const hourAngle = (hour % 12) * 30 + minute / 2;
  const arc = (hourAngle - minuteAngle + 360) % 360;
  return {
    minuteAngle,
    hourAngle,
    // Give near-coincident hands a full turn so midnight also produces an echo.
    arrivalAngle: minuteAngle + (arc < 45 ? arc + 360 : arc),
    hourBits: hour.toString(2).padStart(5, '0'),
    minuteBits: minute.toString(2).padStart(6, '0'),
  };
}
