export function parseExtensionPanel(
  text: string,
  expectedDomain: string,
  expectedMonth: string,
): {
  domain: string;
  month: string;
  fields: { visits: string; bounce: string; pages: string; duration: string };
  payload: { visits: number; bounceRate: number; pagesPerVisit: number; timeOnSite: number };
};
export function parseDisplayedPanel(text: string, expectedDomain: string): ReturnType<typeof parseExtensionPanel>;
