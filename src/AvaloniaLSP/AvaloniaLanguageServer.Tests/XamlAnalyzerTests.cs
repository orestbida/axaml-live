using Avalonia.Ide.CompletionEngine;
using AvaloniaLanguageServer.Services;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Xunit;
using Metadata = Avalonia.Ide.CompletionEngine.Metadata;

namespace AvaloniaLanguageServer.Tests;

/// <summary>Binding checks against x:DataType, with a hand-made metadata and an in-memory compilation.</summary>
public sealed class XamlAnalyzerTests {
    const string Avalonia = "https://github.com/avaloniaui";

    static readonly Metadata Metadata = CreateMetadata();
    static readonly Compilation Compilation = CSharpCompilation.Create("App",
        new[] { CSharpSyntaxTree.ParseText("namespace App; public class MainViewModel { public string Name { get; set; } = \"\"; }") },
        new[] { MetadataReference.CreateFromFile(typeof(object).Assembly.Location) },
        new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

    static Metadata CreateMetadata() {
        var metadata = new Metadata();
        var str = new MetadataType("String") { FullName = "System.String" };
        foreach (var name in new[] { "UserControl", "StackPanel", "TextBlock" }) {
            var type = new MetadataType(name) { FullName = $"Avalonia.Controls.{name}" };
            type.Properties.Add(new MetadataProperty("Text", str, type, false, false, true, true));
            metadata.AddType(Avalonia, type);
        }
        return metadata;
    }

    static string View(string rootAttributes, string content) =>
        $"<UserControl xmlns=\"{Avalonia}\" xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" xmlns:vm=\"using:App\" " +
        $"x:DataType=\"vm:MainViewModel\" {rootAttributes}>{content}</UserControl>";

    static string[] BindingWarnings(string xaml) =>
        new XamlAnalyzer(new XamlDocument(xaml), Metadata, Compilation).Analyze()
            .Where(d => d.Code?.String == "AVLS0101").Select(d => d.Message).ToArray();

    static string[] Hints(string xaml) =>
        new XamlAnalyzer(new XamlDocument(xaml), Metadata, Compilation).BindingTypeHints().Select(h => h.Label).ToArray();

    [Fact]
    public void A_compiled_binding_to_a_missing_property_is_reported() {
        Assert.Single(BindingWarnings(View("", "<TextBlock Text=\"{Binding Missing}\" />")));
        Assert.Empty(BindingWarnings(View("", "<TextBlock Text=\"{Binding Name}\" />")));
    }

    [Fact]
    public void A_binding_where_compiled_bindings_are_off_is_not_checked() {
        Assert.Empty(BindingWarnings(View("x:CompileBindings=\"False\"", "<TextBlock Text=\"{Binding Missing}\" />")));
        Assert.Empty(Hints(View("x:CompileBindings=\"False\"", "<TextBlock Text=\"{Binding Name}\" />")));
    }

    [Fact]
    public void A_CompiledBinding_is_checked_even_where_compiled_bindings_are_off() {
        Assert.Single(BindingWarnings(View("x:CompileBindings=\"False\"", "<TextBlock Text=\"{CompiledBinding Missing}\" />")));
    }

    [Fact]
    public void The_nearest_CompileBindings_wins() {
        var xaml = View("x:CompileBindings=\"False\"",
            "<StackPanel x:CompileBindings=\"True\"><TextBlock Text=\"{Binding Missing}\" /></StackPanel>");
        Assert.Single(BindingWarnings(xaml));
        Assert.Equal(new[] { ": string" }, Hints(View("x:CompileBindings=\"False\"",
            "<StackPanel x:CompileBindings=\"True\"><TextBlock Text=\"{Binding Name}\" /></StackPanel>")));
    }
}
