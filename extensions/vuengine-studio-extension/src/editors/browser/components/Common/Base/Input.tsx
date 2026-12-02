import { nls } from '@theia/core';
import { debounce, isInteger } from 'lodash';
import React, { FocusEventHandler, MouseEventHandler, RefObject, useContext, useEffect, useMemo, useRef, useState } from 'react';
import styled from 'styled-components';
import { EditorsContext, EditorsContextType } from '../../../ves-editors-types';
import VContainer from '../../Common/Base/VContainer';
import { clamp } from '../../Common/Utils';
import InfoLabel from '../InfoLabel';

interface InputProps {
    value: string | number
    setValue?: (data: string | number) => void
    type?: 'string' | 'number'
    label?: string
    tooltip?: string
    size?: 'small' | 'large'
    title?: string
    placeholder?: string
    min?: number
    max?: number
    defaultValue?: string | number
    step?: number
    disabled?: boolean
    readOnly?: boolean
    clearable?: boolean
    style?: object
    tabIndex?: number
    autoFocus?: boolean
    width?: number
    grow?: number
    id?: string
    className?: string
    onClick?: MouseEventHandler<HTMLInputElement>
    onBlur?: FocusEventHandler<HTMLInputElement>
    inputRef?: RefObject<HTMLInputElement>
}

const ClearableContainer = styled.div`
    display: inline-block;
    position: relative;

    i {
        cursor: pointer;
        display: none !important;
        position: absolute;
        right: 8px;
        top: 5px;

        &.invalid {
            color: var(--theia-focusBorder); 
            display: block !important;
            right: 20px;
        }

        &:hover {
            color: var(--theia-focusBorder);
        }
    }

    &:hover {
        i {
            display: inline-block !important;
        }
    }
`;

export default function Input(props: InputProps): React.JSX.Element {
    const {
        type,
        size,
        value, defaultValue,
        label, tooltip, title, placeholder,
        min, max, step,
        disabled, readOnly, clearable,
        id, className, style, width, grow,
        tabIndex, autoFocus,
        onClick, onBlur,
        inputRef,
    } = props;
    const { enableCommands, disableCommands } = useContext(EditorsContext) as EditorsContextType;
    const [internalValue, setInternalValue] = useState<string | number>(value ?? defaultValue);
    const [invalid, setInvalid] = useState<boolean>(false);
    const latestProps = useRef<InputProps>(props);
    latestProps.current = props;
    const committedValue = useRef<string | number>(value);
    const editPending = useRef<boolean>(false);

    const isNumeric = (v: number | string): boolean => {
        if (typeof v === 'number') {
            return true;
        }
        return !isNaN(v as unknown as number) && !isNaN(parseFloat(v));
    };

    const updateInternalValue = (iv: string | number) => {
        if (type === 'number' && isNumeric(iv as unknown as number)) {
            iv = clamp(
                isInteger(step) ? parseInt(iv as string) : parseFloat(iv as string),
                Number.MIN_SAFE_INTEGER, // do not enforce min value here
                max ?? Number.MAX_SAFE_INTEGER,
                defaultValue as number ?? min ?? 0
            );
            setInternalValue(iv);
        } else {
            setInternalValue(iv);
        }

        validateAndUpdateValue(iv);
    };

    const handleOnFocus = () => {
        if (disableCommands) {
            disableCommands();
        }
    };

    const handleOnBlur = () => {
        if (enableCommands) {
            enableCommands();
        }
    };

    const commitValue = (iv: string | number): void => {
        editPending.current = false;
        const { type: currentType, min: currentMin, setValue: currentSetValue } = latestProps.current;
        if (currentType === 'number' && isNumeric(iv) && (currentMin === undefined || (iv as number) >= currentMin)) {
            committedValue.current = iv;
            if (currentSetValue) {
                currentSetValue(iv);
            }
            setInvalid(false);
        } else if (currentType !== 'number') {
            committedValue.current = (iv as string).trim();
            if (currentSetValue) {
                currentSetValue(committedValue.current);
            }
            setInvalid(false);
        } else {
            setInvalid(true);
        }
    };

    const debouncedCommitValue = useMemo(() => debounce(commitValue, type === 'number' ? 250 : 500), []);

    const validateAndUpdateValue = (iv: string | number): void => {
        editPending.current = true;
        debouncedCommitValue(iv);
    };

    useEffect(() => () => debouncedCommitValue.flush(), []);

    useEffect(() => {
        if (editPending.current || value === committedValue.current) {
            return;
        }
        committedValue.current = value;
        setInternalValue(value);
    }, [
        value
    ]);

    return (
        <VContainer grow={grow}>
            {label !== undefined &&
                <InfoLabel
                    label={label}
                    tooltip={tooltip}
                />
            }
            <div>
                <ClearableContainer
                    style={{
                        width: width ?? '100%',
                    }}
                >
                    <input
                        id={id}
                        ref={inputRef}
                        className={`theia-input${size ? ` ${size}` : ''}${className ? ` ${className}` : ''}`}
                        type={type}
                        min={min}
                        max={max}
                        step={step}
                        value={internalValue}
                        onChange={e => updateInternalValue(e.target.value)}
                        onFocus={handleOnFocus}
                        onBlur={e => {
                            debouncedCommitValue.flush();
                            handleOnBlur();
                            if (onBlur) {
                                onBlur(e);
                            }
                        }}
                        onClick={onClick}
                        disabled={disabled}
                        readOnly={readOnly}
                        style={{
                            boxSizing: 'border-box',
                            width: width ?? '100%',
                            ...(style ?? {})
                        }}
                        tabIndex={tabIndex}
                        autoFocus={autoFocus}
                        title={title}
                        placeholder={placeholder}
                    />
                    {clearable && !!internalValue && !disabled && !readOnly &&
                        <i
                            className="codicon codicon-x"
                            onClick={() => updateInternalValue(type === 'number'
                                ? (defaultValue as number ?? 0)
                                : (defaultValue as string ?? '')
                            )}
                            title={nls.localizeByDefault('Clear')}
                        />
                    }
                    {invalid &&
                        <i
                            className="codicon codicon-warning invalid"
                            title={nls.localizeByDefault('Invalid')}
                        />
                    }
                </ClearableContainer>
            </div>
        </VContainer>
    );
}
