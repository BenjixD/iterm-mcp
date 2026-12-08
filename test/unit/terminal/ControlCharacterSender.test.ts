import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import ControlCharacterSender from '../../../src/terminal/ControlCharacterSender.js';

describe('ControlCharacterSender', () => {
  const run = jest.fn<(script: string) => Promise<string>>();
  let sendControlCharacter: ControlCharacterSender;

  beforeEach(() => {
    run.mockReset().mockResolvedValue('');
    sendControlCharacter = new ControlCharacterSender(run);
  });

  test('should send standard control character (Ctrl+C)', async () => {
    // Act
    await sendControlCharacter.send('C');
    
    // Assert - C is ASCII 67, Ctrl+C is ASCII 3 (67-64)
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('ASCII character 3')
    );
  });
  
  test('sends only the control character, not a Return after it', async () => {
    await sendControlCharacter.send('L');
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('write text (ASCII character 12) newline NO')
    );
  });

  test('should handle lowercase letters correctly', async () => {
    // Act
    await sendControlCharacter.send('c');
    
    // Assert
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('ASCII character 3')
    );
  });
  
  test('should handle telnet escape character (Ctrl+])', async () => {
    // Act
    await sendControlCharacter.send(']');
    
    // Assert - Group Separator (GS) is ASCII 29
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('ASCII character 29')
    );
  });
  
  test('should handle escape key', async () => {
    // Act
    await sendControlCharacter.send('ESC');
    
    // Assert - Escape is ASCII 27
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('ASCII character 27')
    );
    
    // Test with alternative format
    await sendControlCharacter.send('escape');
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('ASCII character 27')
    );
  });
  
  test('should throw an error for invalid control characters', async () => {
    // Act & Assert
    await expect(sendControlCharacter.send('123')).rejects.toThrow(
      'Invalid control character letter'
    );
  });
  
  test('should throw an error when execution fails', async () => {
    // Arrange - Make the mock throw an error
    run.mockRejectedValue(new Error('Command execution failed'));
    
    // Act & Assert
    await expect(sendControlCharacter.send('C')).rejects.toThrow(
      'Failed to send control character: Command execution failed'
    );
  });
});