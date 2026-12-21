import { isParameterTemplate, type ActionJsonSchema } from '@mudkipme/klinklang-domain'
import React, { useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { FieldValidityContext } from './field-validity'
import { Button } from '../../../components/ui/button'
import { Checkbox } from '../../../components/ui/checkbox'
import { Input } from '../../../components/ui/input'
import { Label } from '../../../components/ui/label'
import { Textarea } from '../../../components/ui/textarea'
import {
  asFormJsonSchema,
  createDefaultValue,
  humanizeFieldName,
  type FormJsonSchema
} from './schema-form'

interface SchemaDrivenFormProps {
  schema: ActionJsonSchema
  value: unknown
  onChange: (value: Record<string, unknown>) => void
  disabled?: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
)

const toRecord = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {}

interface JsonValueEditorProps {
  label?: string
  value: unknown
  onChange: (value: unknown) => void
  disabled?: boolean
}

export const JsonValueEditor: React.FC<JsonValueEditorProps> = ({ value, onChange, disabled, label = 'JSON input' }) => {
  const id = useId()
  const reportIssue = useContext(FieldValidityContext)
  const committed = useRef(JSON.stringify(value ?? null))
  const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2))
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const serialized = JSON.stringify(value ?? null)
    if (serialized === committed.current) return
    committed.current = serialized
    setText(JSON.stringify(value ?? null, null, 2))
    setError(null)
  }, [value])
  useEffect(() => {
    reportIssue(id, error === null ? null : `${label}: invalid JSON`)
    return () => { reportIssue(id, null) }
  }, [error, id, label, reportIssue])
  return (
    <div className='space-y-1'>
      <Textarea
        aria-label={label}
        aria-invalid={error !== null}
        aria-describedby={error === null ? undefined : `${id}-error`}
        className='min-h-24 font-mono text-xs'
        value={text}
        disabled={disabled}
        onChange={(event) => {
          setText(event.target.value)
          try {
            const parsed: unknown = JSON.parse(event.target.value)
            committed.current = JSON.stringify(parsed)
            setError(null)
            onChange(parsed)
          } catch (_cause: unknown) {
            setError('Invalid JSON')
          }
        }}
      />
      {error !== null && <div id={`${id}-error`} role='alert' className='text-xs text-destructive'>{error}</div>}
    </div>
  )
}

interface RecordEditorProps {
  value: unknown
  onChange: (value: Record<string, unknown>) => void
  disabled?: boolean
}

const RecordEditor: React.FC<RecordEditorProps> = ({ value, onChange, disabled }) => {
  const record = toRecord(value)
  const entries = Object.entries(record)
  const updateEntry = (index: number, key: string, entryValue: unknown): void => {
    if (entries.some(([name], entryIndex) => entryIndex !== index && name === key)) return
    const nextEntries: Array<[string, unknown]> = entries.map(([previousKey, previousValue], entryIndex) => (
      entryIndex === index ? [key, entryValue] : [previousKey, previousValue]
    ))
    onChange(Object.fromEntries(nextEntries))
  }
  return (
    <div className='space-y-2'>
      {entries.map(([key, entryValue], index) => (
        <div className='grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-start gap-2' key={index}>
          <Input
            aria-label='Key'
            value={key}
            disabled={disabled}
            onChange={(event) => { updateEntry(index, event.target.value, entryValue) }}
          />
          {typeof entryValue === 'string'
            ? (
              <Input
                aria-label='Value'
                value={entryValue}
                disabled={disabled}
                onChange={(event) => { updateEntry(index, key, event.target.value) }}
              />
              )
            : (
              <JsonValueEditor
                label={`${key === '' ? 'Entry' : key} value`}
                value={entryValue}
                disabled={disabled}
                onChange={(nextValue) => { updateEntry(index, key, nextValue) }}
              />
              )}
          <Button
            type='button'
            size='sm'
            variant='ghost'
            disabled={disabled}
            onClick={() => { onChange(Object.fromEntries(entries.filter((_, entryIndex) => entryIndex !== index))) }}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type='button'
        size='sm'
        variant='outline'
        disabled={disabled}
        onClick={() => {
          let key = 'entry'
          let suffix = 2
          while (Object.hasOwn(record, key)) {
            key = `entry-${suffix}`
            suffix += 1
          }
          onChange({ ...record, [key]: '' })
        }}
      >
        Add entry
      </Button>
    </div>
  )
}

interface LiteralEditorProps {
  label: string
  schema: FormJsonSchema
  value: unknown
  onChange: (value: unknown) => void
  disabled?: boolean
}

const LiteralEditor: React.FC<LiteralEditorProps> = ({ schema, value, onChange, disabled, label }) => {
  const enumOptions = schema.enum?.filter((entry): entry is string => typeof entry === 'string')
  const options = schema['x-ui-options'] ?? enumOptions
  if (options !== undefined && options.length > 0) {
    const selectedValue = typeof value === 'string' ? value : options[0]
    const includeCustomOption = typeof value === 'string' && value.length > 0 && !options.includes(value)
    return (
      <select
        aria-label={label}
        className='h-9 w-full rounded-md border bg-background px-3 text-sm'
        value={selectedValue}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}
      >
        {includeCustomOption && <option value={value}>{value}</option>}
        {options.map(option => <option key={option} value={option}>{option}</option>)}
      </select>
    )
  }
  if (schema.type === 'boolean') {
    return (
      <label className='flex items-center gap-2 text-xs'>
        <Checkbox
          checked={value === true}
          disabled={disabled}
          onCheckedChange={(checked) => { onChange(Boolean(checked)) }}
        />
        Enabled
      </label>
    )
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    return (
      <Input
        aria-label={label}
        type='number'
        step={schema.type === 'integer' ? 1 : 'any'}
        value={typeof value === 'number' ? value : 0}
        disabled={disabled}
        onChange={(event) => { onChange(Number(event.target.value)) }}
      />
    )
  }
  if (schema.type === 'array' && schema.items?.enum !== undefined) {
    const selected: unknown[] = Array.isArray(value) ? value : []
    return (
      <div className='flex flex-wrap gap-3'>
        {schema.items.enum.map(option => (
          <label className='flex items-center gap-2 text-xs' key={String(option)}>
            <Checkbox
              checked={selected.includes(option)}
              disabled={disabled}
              onCheckedChange={(checked) => {
                onChange(checked === true
                  ? [...selected, option]
                  : selected.filter(candidate => !Object.is(candidate, option)))
              }}
            />
            {String(option)}
          </label>
        ))}
      </div>
    )
  }
  if (schema.type === 'object' && schema.additionalProperties !== undefined && schema.properties === undefined) {
    return <RecordEditor value={value} onChange={onChange} disabled={disabled} />
  }
  if (schema.type === 'object' && schema.properties !== undefined) {
    return (
      <ObjectFields
        schema={schema}
        value={toRecord(value)}
        onChange={onChange}
        disabled={disabled}
        nested
      />
    )
  }
  if (schema.type === 'array' || schema.oneOf !== undefined || schema.anyOf !== undefined || schema.type === undefined) {
    return <JsonValueEditor label={label} value={value} onChange={onChange} disabled={disabled} />
  }
  const widget = schema['x-ui-widget']
  if (widget === 'textarea' || widget === 'code') {
    return (
      <Textarea
        aria-label={label}
        className={widget === 'code' ? 'min-h-20 font-mono text-xs' : 'min-h-20'}
        value={typeof value === 'string' ? value : ''}
        disabled={disabled}
        onChange={(event) => { onChange(event.target.value) }}
      />
    )
  }
  return (
    <Input
        aria-label={label}
      type={schema.format === 'uri' ? 'url' : 'text'}
      value={typeof value === 'string' ? value : ''}
      disabled={disabled}
      onChange={(event) => { onChange(event.target.value) }}
    />
  )
}

interface ObjectFieldsProps {
  schema: FormJsonSchema
  value: Record<string, unknown>
  onChange: (value: Record<string, unknown>) => void
  disabled?: boolean
  nested?: boolean
}

const ObjectFields: React.FC<ObjectFieldsProps> = ({ schema, value, onChange, disabled, nested = false }) => {
  const properties = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  return (
    <div className={nested ? 'space-y-3 rounded-md border p-3' : 'space-y-4'}>
      {Object.entries(properties).map(([name, propertySchema]) => {
        const expressionKey = `${name}.$`
        const expression = value[expressionKey]
        const expressionMode = expression !== undefined
        const template = value[name]
        const templateMode = !expressionMode && isParameterTemplate(template)
        const present = Object.hasOwn(value, name) || expressionMode
        const setLiteral = (nextValue: unknown): void => {
          onChange(Object.fromEntries([
            ...Object.entries(value).filter(([key]) => key !== expressionKey && key !== name),
            [name, nextValue]
          ]))
        }
        const setExpression = (path: string): void => {
          onChange(Object.fromEntries([
            ...Object.entries(value).filter(([key]) => key !== name && key !== expressionKey),
            [expressionKey, path]
          ]))
        }
        return (
          <div className='space-y-1.5' key={name}>
            <div className='flex items-center justify-between gap-2'>
              <Label>{propertySchema.title ?? humanizeFieldName(name)}{required.has(name) ? '' : ' (optional)'}</Label>
              <div className='flex items-center gap-1'>
                {!required.has(name) && !present && (
                  <Button
                    type='button'
                    variant='outline'
                    size='sm'
                    disabled={disabled}
                    onClick={() => { setLiteral(createDefaultValue(propertySchema)) }}
                  >
                    Add
                  </Button>
                )}
                {(present || required.has(name)) && (
                  <>
                    <Button
                      type='button'
                      variant={expressionMode || templateMode ? 'ghost' : 'secondary'}
                      size='sm'
                      disabled={disabled === true || (!expressionMode && !templateMode)}
                      onClick={() => { setLiteral(createDefaultValue(propertySchema)) }}
                    >
                      Value
                    </Button>
                    <Button
                      type='button'
                      variant={expressionMode ? 'secondary' : 'ghost'}
                      size='sm'
                      disabled={disabled === true || expressionMode}
                      onClick={() => { setExpression('$') }}
                    >
                      JSONPath
                    </Button>
                    {(propertySchema.type === 'string' || templateMode) && (
                      <Button
                        type='button'
                        variant={templateMode ? 'secondary' : 'ghost'}
                        size='sm'
                        disabled={disabled === true || templateMode}
                        onClick={() => { setLiteral({ Template: typeof value[name] === 'string' ? value[name] : '' }) }}
                      >
                        Template
                      </Button>
                    )}
                    {!required.has(name) && (
                      <Button
                        type='button'
                        variant='ghost'
                        size='sm'
                        disabled={disabled}
                        onClick={() => {
                          onChange(Object.fromEntries(
                            Object.entries(value).filter(([key]) => key !== name && key !== expressionKey)
                          ))
                        }}
                      >
                        Clear
                      </Button>
                    )}
                  </>
                )}
              </div>
            </div>
            {propertySchema.description !== undefined && (
              <div className='text-xs text-muted-foreground'>{propertySchema.description}</div>
            )}
            {(present || required.has(name)) && (expressionMode
              ? (
                <Input
                  aria-label={`${propertySchema.title ?? humanizeFieldName(name)} JSONPath`}
                  className='font-mono text-xs'
                  value={typeof expression === 'string' ? expression : '$'}
                  disabled={disabled}
                  onChange={(event) => { setExpression(event.target.value) }}
                />
                )
              : templateMode
                ? (
                  <Textarea
                    aria-label={`${propertySchema.title ?? humanizeFieldName(name)} template`}
                    className='min-h-20 font-mono text-xs'
                    value={template.Template}
                    disabled={disabled}
                    onChange={(event) => { setLiteral({ Template: event.target.value }) }}
                  />
                  )
                : (
                  <LiteralEditor
                    label={propertySchema.title ?? humanizeFieldName(name)}
                    schema={propertySchema}
                    value={value[name] ?? createDefaultValue(propertySchema)}
                    onChange={setLiteral}
                    disabled={disabled}
                  />
                  ))}
          </div>
        )
      })}
      {Object.keys(properties).length === 0 && (
        <JsonValueEditor value={value} onChange={(next) => { onChange(toRecord(next)) }} disabled={disabled} />
      )}
    </div>
  )
}

export const SchemaDrivenForm: React.FC<SchemaDrivenFormProps> = ({ schema, value, onChange, disabled }) => {
  const formSchema = useMemo(() => asFormJsonSchema(schema), [schema])
  if (formSchema.type !== 'object' && formSchema.properties === undefined) {
    return <JsonValueEditor value={value} onChange={(next) => { onChange(toRecord(next)) }} disabled={disabled} />
  }
  return (
    <ObjectFields
      schema={formSchema}
      value={toRecord(value)}
      onChange={onChange}
      disabled={disabled}
    />
  )
}
