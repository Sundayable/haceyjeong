/** Send a form as JSON. True only when the server says the inquiry was delivered. */
export async function submitForm(url: string, data: object): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    return res.ok;
  } catch (err) {
    console.error("form submit failed:", err);
    return false;
  }
}
