import { useState } from 'react';
import Form from '@rjsf/mui';
import type { RJSFSchema } from '@rjsf/utils';
import validator from '@rjsf/validator-ajv8';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';

const schema: RJSFSchema = {
  type: 'object',
  properties: { departure: { type: 'string', format: 'date', title: 'Departure' } },
};
function Parent() {
  const [formData, setFormData] = useState({ departure: '2026-04-15' });
  return (
    <>
      <Form
        schema={schema}
        validator={validator}
        formData={formData}
        onChange={(event) => setFormData(event.formData)}
      />
      <output aria-label='Saved date'>{formData.departure}</output>
    </>
  );
}
it('edits the default date through a Form without a picker provider', async () => {
  const user = userEvent.setup();
  const { container } = render(<Parent />);
  const input = container.querySelector<HTMLInputElement>('input[type="date"]')!;
  expect(input).toHaveValue('2026-04-15');
  await user.click(input);
  await user.clear(input);
  expect(input).toHaveValue('');
  await user.paste('2026-04-16');
  expect(screen.getByRole('status', { name: 'Saved date' })).toHaveTextContent('2026-04-16');
  expect(screen.queryByRole('button', { name: /choose date/i })).not.toBeInTheDocument();
});
