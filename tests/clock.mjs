// The suite runs on a fixed date. The demo data is dated back from today
// and the tests name real dates beside it, so on the real clock a test goes
// wrong as the calendar moves: on the 1st of a month, at a month's end, when
// one country changes its clocks before another. The clock still runs from
// the fixed moment on, so anything that waits or expires behaves as usual.
//
// helpers.mjs loads this in the test process and in every server it starts,
// with one offset for all of them so they agree on the time.

const STARTS_AT = '2026-12-02T08:00:00Z';

const RealDate = Date;
const given = Number(process.env.TEST_CLOCK_OFFSET);
const offset = process.env.TEST_CLOCK_OFFSET && Number.isFinite(given) ? given : RealDate.parse(STARTS_AT) - RealDate.now();
process.env.TEST_CLOCK_OFFSET = String(offset);

const now = () => RealDate.now() + offset;

function TestDate(...args) {
  if (!new.target) return new RealDate(now()).toString();
  return Reflect.construct(RealDate, args.length ? args : [now()], new.target);
}
Object.setPrototypeOf(TestDate, RealDate);
TestDate.prototype = RealDate.prototype;
TestDate.now = now;
globalThis.Date = TestDate;

// A formatter asked for no date at all means now.
const formatter = Intl.DateTimeFormat.prototype;
const format = Object.getOwnPropertyDescriptor(formatter, 'format').get;
Object.defineProperty(formatter, 'format', {
  configurable: true,
  get() {
    const bound = format.call(this);
    return (date) => bound(date === undefined ? now() : date);
  }
});
const formatToParts = formatter.formatToParts;
formatter.formatToParts = function (date) {
  return formatToParts.call(this, date === undefined ? now() : date);
};
